import { z } from 'zod';
import type { EvidenceRef, FrameRef, Region, RelPoint, RunMode } from './common.js';
import { evidenceRefSchema, sideEffectLevelSchema, terminalStateSchema } from './common.js';
import { inputAxisSchema, mouseButtonSchema, pointerClickCountSchema } from './device.js';
import type { ExecutionRef } from './execution.js';
import { hostActionSchema } from './host.js';
import type { BudgetSnapshot, StateLedger, VerifyResult } from './run.js';
import { intentSchema, leaseModeSchema } from './run-context.js';
import type { Assertion, AssertionResult } from './workflow.js';
import { assertionSchema, targetAnchorSchema } from './workflow.js';

// Model contract (TRD §3.11, §4.8–§4.9). OpenAI-compatible endpoints only; the
// profile is identified by a local id, and no vendor or model name appears in
// code, events, Trace or logs.

/* ------------------------------------------------------------------- tools */

/** PRD §9.2 tool whitelist plus §9.5 evidence retrieval. */
export const TOOL_NAMES = [
  // 游戏动作层：作用于一个已绑定窗口
  'screenshot',
  'tap',
  'key',
  'hold',
  'move',
  'wheel',
  'drag',
  'chord',
  'acquireWindow',
  'discoverTargets',
  'observe',
  'switchWindow',
  'releaseWindow',
  'wait',
  'queryState',
  'fetchEvidence',
  'done',
  // 通用执行层（TRD §5.13）：作用于整台电脑
  'launchApp',
  'shell',
  'readFile',
  'writeFile',
  'applyPatch',
  'deletePath',
  'movePath',
  'makeDir',
  'searchFiles',
  'listDir',
  'osClick',
  'osKey',
  'clipboardRead',
  'clipboardWrite',
  // 0.2.0：工作区工具、受限子代理与 MCP/插件调用
  'buildTool',
  'verifyTool',
  'runTool',
  'rollbackTool',
  'spawnAgent',
  'joinAgent',
  'cancelAgent',
  'invokePlugin',
] as const;

export const toolNameSchema = z.enum(TOOL_NAMES);
export type ToolName = z.infer<typeof toolNameSchema>;

/* ----------------------------------------------------------------- profile */

export const MODEL_STRUCTURED_OUTPUTS = ['json_schema', 'tool_call', 'text_only'] as const;

export const modelCapabilitiesSchema = z.strictObject({
  imageInput: z.boolean(),
  /** Strict structured output path; `text_only` profiles cannot explore. */
  structuredOutput: z.enum(MODEL_STRUCTURED_OUTPUTS),
  /** Endpoint accepts the normalized strict schema (root object, no root unions). */
  portableSchema: z.boolean(),
  contextWindowTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  streaming: z.boolean(),
});

export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const modelPricingSchema = z.strictObject({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  /** Cache-read price per million tokens; absent when the catalog does not say. */
  cacheReadPerMTok: z.number().nonnegative().optional(),
  /** Cache-write price per million tokens; absent when the catalog does not say. */
  cacheWritePerMTok: z.number().nonnegative().optional(),
  imagePerImage: z.number().nonnegative().optional(),
  currency: z.literal('USD'),
});

export type ModelPricing = z.infer<typeof modelPricingSchema>;

/**
 * A local endpoint profile. `endpointId`, `modelId` and `credentialRef` are
 * configuration identifiers (TRD §4.10A): they never become event, Trace or log
 * fields (TRD §3.11) and `credentialRef` is a reference, never a secret.
 */
export const modelProfileSchema = z.strictObject({
  id: z.string().min(1),
  endpointId: z.string().min(1),
  modelId: z.string().min(1),
  credentialRef: z.string().min(1),
  capabilities: modelCapabilitiesSchema,
  pricing: modelPricingSchema.optional(),
});

export type ModelProfile = z.infer<typeof modelProfileSchema>;

/* ------------------------------------------------------------------- usage */

/** Token, image and cost accounting; unknown values are `null`, never faked. */
export const usageSchema = z.strictObject({
  /** Fresh (uncached) input tokens, as the provider reports them. */
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  imageCount: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  /** Prompt-cache reads; absent when the provider has no cache accounting. */
  cacheReadTokens: z.number().int().nonnegative().nullable().optional(),
  /** Prompt-cache writes; absent when the provider has no cache accounting. */
  cacheWriteTokens: z.number().int().nonnegative().nullable().optional(),
});

export type Usage = z.infer<typeof usageSchema>;

/* ------------------------------------------------- attempt accounting (T08) */

/** Verified overlap between provider input tokens and cache counters. */
export const USAGE_INPUT_RELATIONS = ['exclusive', 'inclusive'] as const;
export const usageInputRelationSchema = z.enum(USAGE_INPUT_RELATIONS);
export type UsageInputRelation = z.infer<typeof usageInputRelationSchema>;

/** Input estimate and output capacity for one provider send. */
export const modelAttemptCeilingSchema = z.strictObject({
  maxInputTokens: z.number().int().nonnegative(),
  maxOutputTokens: z.number().int().nonnegative(),
});
export type ModelAttemptCeiling = z.infer<typeof modelAttemptCeilingSchema>;

export const MODEL_ATTEMPT_STATUSES = [
  'ok',
  'parse_failed',
  'request_failed',
  'auth_failed',
  'timeout',
  'aborted',
  'capability_unsupported',
  'unknown',
] as const;
export const modelAttemptStatusSchema = z.enum(MODEL_ATTEMPT_STATUSES);
export type ModelAttemptStatus = z.infer<typeof modelAttemptStatusSchema>;

export const modelAttemptTokenUsageSchema = z.strictObject({
  inputTokens: z.number().nullable().optional(),
  outputTokens: z.number().nullable().optional(),
  cacheReadTokens: z.number().nullable().optional(),
  cacheWriteTokens: z.number().nullable().optional(),
  inputRelation: z.string().nullable().optional(),
});
export type ModelAttemptTokenUsage = z.infer<typeof modelAttemptTokenUsageSchema>;

export const modelAttemptCostSchema = z.strictObject({
  amount: z.number().nullable(),
  currency: z.string().min(1),
  source: z.string().min(1),
});
export type ModelAttemptCost = z.infer<typeof modelAttemptCostSchema>;

export const modelAttemptOutcomeSchema = z.strictObject({
  purpose: z.string().min(1),
  modelVersion: z.string().min(1),
  providerRequestId: z.string().min(1).nullable().optional(),
  status: modelAttemptStatusSchema,
  usage: modelAttemptTokenUsageSchema.nullable().optional(),
  cost: modelAttemptCostSchema.nullable().optional(),
  durationMs: z.number().int().nonnegative(),
});
export type ModelAttemptOutcome = z.infer<typeof modelAttemptOutcomeSchema>;

/**
 * Accounting port implemented by `AttemptLedger` (core). Keeping this
 * structural keeps the model adapter free of core imports.
 */
export interface ModelAttemptLedger {
  reserve(ref: ExecutionRef, ceiling: ModelAttemptCeiling): Promise<string>;
  settle(attemptId: string, outcome: ModelAttemptOutcome): Promise<BudgetSnapshot>;
}

/** Per-call accounting context passed by the loop through `CallOptions`. */
export type ModelCallAccounting = {
  /** Ledger override; defaults to `PiModelPortOptions.accounting?.ledger`. */
  ledger?: ModelAttemptLedger;
  ref: ExecutionRef;
  /** Attempt purpose recorded in the ledger (`act`, `summarize`, `directory`, ...). */
  purpose: string;
  /** Ceiling for each provider send; a function receives the pre-send estimate. */
  ceiling: ModelAttemptCeiling | ((estimate: TokenEstimate) => ModelAttemptCeiling);
  /**
   * Verified provider relation for the converted `Usage`. Omitted defaults to
   * `exclusive` (the pi-ai normalized shape); `null` records unknown overlap.
   */
  usageRelation?: UsageInputRelation | null;
  /** Billable cost source for port-computed cost; defaults to `pricing`. */
  costSource?: 'provider' | 'pricing';
  /** Model version recorded in attempts; defaults to the port profile's model id. */
  modelVersion?: string;
  /**
   * Whether provider token counts are reported. Directory requests default to
   * `unreported` so no tokens are invented; other calls default to `reported`.
   */
  usageReporting?: 'reported' | 'unreported';
};

/* ---------------------------------------------------------------- cache/estimate */

/**
 * What the adapter actually asked the endpoint to cache (Issue #47). `status`
 * is evidence, not a guess: `unsupported` means no cache mechanism was
 * configured and the provider reported no cache reads.
 */
export const cacheObservationSchema = z.strictObject({
  mode: z.enum(['cache_control', 'prompt_cache_key', 'none']),
  status: z.enum(['hit', 'miss', 'unsupported']),
});

export type CacheObservation = z.infer<typeof cacheObservationSchema>;

/**
 * The request estimate the adapter recorded for this call. `rawInputTokens` is
 * the deterministic estimate before calibration; `inputTokens` applies the
 * model-scoped factor learned from earlier provider usage.
 */
export const tokenEstimateSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  rawInputTokens: z.number().int().nonnegative(),
  factor: z.number().positive(),
});

export type TokenEstimate = z.infer<typeof tokenEstimateSchema>;

/* ------------------------------------------------------------- ledger query */

/** Read-only query against the state ledger (`queryState` action). */
export const querySpecSchema = z.strictObject({
  fields: z.array(z.string().min(1)).min(1).optional(),
  includeStale: z.boolean().optional(),
});

export type QuerySpec = z.infer<typeof querySpecSchema>;

/* ------------------------------------------------------------- AgentAction */

const actionCommon = {
  expectedPost: z.array(assertionSchema),
  sideEffect: sideEffectLevelSchema,
  reason: z.string().min(1),
};

export const tapActionSchema = z.strictObject({
  kind: z.literal('tap'),
  ...actionCommon,
  target: targetAnchorSchema,
  button: mouseButtonSchema.optional(),
  count: pointerClickCountSchema.optional(),
});

export const keyActionSchema = z.strictObject({
  kind: z.literal('key'),
  ...actionCommon,
  keys: z.array(z.string().min(1)).min(1),
});

/** Bounded long-press (e.g. hold-to-run), capped at 10 seconds; releases in finally. */
export const holdActionSchema = z.strictObject({
  kind: z.literal('hold'),
  ...actionCommon,
  key: z.string().min(1),
  durationMs: z.number().int().positive().max(10_000),
});

/** Independent relative mouse move (Maa `post_relative_move`). */
export const moveActionSchema = z
  .strictObject({
    kind: z.literal('move'),
    ...actionCommon,
    dx: z.number().int().min(-4096).max(4096),
    dy: z.number().int().min(-4096).max(4096),
  })
  .refine((action) => action.dx !== 0 || action.dy !== 0, {
    message: 'move needs a non-zero dx or dy',
  });

/** Recorded wheels retain the observed anchor, axis and signed notch count. */
export const wheelActionSchema = z
  .strictObject({
    kind: z.literal('wheel'),
    ...actionCommon,
    dx: z.number().int().min(-1200).max(1200).optional(),
    dy: z.number().int().min(-1200).max(1200).optional(),
    at: z
      .strictObject({
        target: targetAnchorSchema,
        axis: inputAxisSchema,
        steps: z
          .number()
          .int()
          .min(-12)
          .max(12)
          .refine((steps) => steps !== 0),
      })
      .optional(),
  })
  .refine(
    (action) =>
      action.at === undefined
        ? (action.dx ?? 0) !== 0 || (action.dy ?? 0) !== 0
        : action.dx === undefined && action.dy === undefined,
    {
      message: 'wheel needs an anchored gesture or a non-zero dx or dy, not both',
    },
  );

/** Bounded drag from a resolved anchor to another resolved anchor. */
export const dragActionSchema = z.strictObject({
  kind: z.literal('drag'),
  ...actionCommon,
  from: targetAnchorSchema,
  to: targetAnchorSchema,
  button: mouseButtonSchema.optional(),
  durationMs: z.number().int().positive().max(10_000).optional(),
});

/** Multiple keys held simultaneously, released in reverse order in finally. */
export const chordActionSchema = z.strictObject({
  kind: z.literal('chord'),
  ...actionCommon,
  keys: z.array(z.string().min(1)).min(2),
});

/**
 * Resolve—authorize—claim a target window at run time (I-02). Natural-language
 * goals drive the model to call this; unknown executables are never blind-launched.
 */
export const acquireWindowActionSchema = z
  .strictObject({
    kind: z.literal('acquireWindow'),
    ...actionCommon,
    /** Server-issued short-lived target reference from discoverTargets. */
    targetId: z.string().min(1).optional(),
    mode: leaseModeSchema.optional(),
    // Legacy raw-descriptor shape kept for callers that pre-date target refs.
    executable: z.string().min(1).optional(),
    processName: z.string().min(1).optional(),
    className: z.string().min(1).optional(),
    hwndHex: z.string().min(1).optional(),
    pid: z.number().int().positive().optional(),
    launchIfMissing: z.boolean().optional(),
    timeoutMs: z.number().int().positive().max(120_000).optional(),
  })
  .refine(
    (action) =>
      (action.targetId !== undefined && action.mode !== undefined) ||
      action.executable !== undefined ||
      action.processName !== undefined ||
      action.className !== undefined ||
      action.hwndHex !== undefined ||
      action.pid !== undefined,
    {
      message:
        'acquireWindow needs targetId+mode or one of executable/processName/className/hwndHex/pid',
    },
  );

/** Discover authorized desktop targets and get short-lived target refs. */
export const discoverTargetsActionSchema = z
  .strictObject({
    kind: z.literal('discoverTargets'),
    ...actionCommon,
    intent: intentSchema.optional(),
    goal: z.string().min(1).optional(),
    appHint: z.string().min(1).optional(),
    accountAlias: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
  })
  .refine((action) => action.intent !== undefined || action.goal !== undefined, {
    message: 'discoverTargets needs an intent or goal',
  });

/** Observe the active lease-bound window and receive a short-lived observation ref. */
export const observeActionSchema = z.strictObject({
  kind: z.literal('observe'),
  ...actionCommon,
  leaseId: z.string().min(1),
});

/** Explicitly switch an existing lease to another already-running target. */
export const switchWindowActionSchema = z.strictObject({
  kind: z.literal('switchWindow'),
  ...actionCommon,
  leaseId: z.string().min(1),
  targetId: z.string().min(1),
  mode: leaseModeSchema.optional(),
});

/** Release a lease held by this owner; the coordinator confirms the release. */
export const releaseWindowActionSchema = z.strictObject({
  kind: z.literal('releaseWindow'),
  ...actionCommon,
  leaseId: z.string().min(1),
});

export const waitActionSchema = z.strictObject({
  kind: z.literal('wait'),
  ...actionCommon,
  until: z.array(assertionSchema).min(1),
  timeoutMs: z.number().int().positive().optional(),
});

export const queryStateActionSchema = z.strictObject({
  kind: z.literal('queryState'),
  ...actionCommon,
  query: querySpecSchema,
});

export const screenshotActionSchema = z.strictObject({
  kind: z.literal('screenshot'),
  ...actionCommon,
});

export const fetchEvidenceActionSchema = z.strictObject({
  kind: z.literal('fetchEvidence'),
  ...actionCommon,
  refs: z.array(evidenceRefSchema).min(1),
});

export const doneActionSchema = z.strictObject({
  kind: z.literal('done'),
  ...actionCommon,
});

const workToolVersionSchema = z.union([z.number().int().nonnegative(), z.string().min(1)]);

export const workToolSpecActionSchema = z.strictObject({
  id: z.string().min(1),
  version: workToolVersionSchema,
  rootId: z.string().min(1).optional(),
  files: z
    .union([
      z.record(z.string(), z.string()),
      z.array(
        z.strictObject({
          path: z.string().min(1),
          content: z.string(),
          mode: z.number().int().optional(),
        }),
      ),
    ])
    .optional(),
  sourceDir: z.string().min(1).optional(),
  inputs: z.array(z.string()).optional(),
  outputs: z.array(z.string()).optional(),
  effects: z.array(z.string()).optional(),
  testArgv: z.array(z.string()),
  runArgv: z.array(z.string()),
  buildArgv: z.array(z.string()).optional(),
  installArgv: z.array(z.string()).optional(),
  dependencies: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        version: z.string().min(1),
        license: z.string().min(1),
        integrity: z.string().optional(),
        source: z.string().optional(),
      }),
    )
    .optional(),
  lockfile: z.string().optional(),
  networkOrigins: z.array(z.string()).optional(),
  intent: z.string().optional(),
});

export const buildToolActionSchema = z.strictObject({
  kind: z.literal('buildTool'),
  ...actionCommon,
  spec: workToolSpecActionSchema,
});

export const verifyToolActionSchema = z.strictObject({
  kind: z.literal('verifyTool'),
  ...actionCommon,
  id: z.string().min(1),
  version: workToolVersionSchema,
});

export const runToolActionSchema = z.strictObject({
  kind: z.literal('runTool'),
  ...actionCommon,
  id: z.string().min(1),
  version: workToolVersionSchema,
  args: z.array(z.string()).default([]),
});

export const rollbackToolActionSchema = z.strictObject({
  kind: z.literal('rollbackTool'),
  ...actionCommon,
  id: z.string().min(1),
  version: workToolVersionSchema,
});

const workerRequestScopeSchema = z.strictObject({
  workspaceRoots: z.array(z.string().min(1)).default([]),
  appIds: z.array(z.string().min(1)).default([]),
  accountAliases: z.array(z.string().min(1)).default([]),
  effects: z.array(z.string().min(1)).default([]),
  networkOrigins: z.array(z.string().min(1)).default([]),
  tools: z.array(z.string().min(1)).optional(),
  windows: z
    .array(z.strictObject({ windowId: z.string().min(1), mode: leaseModeSchema }))
    .optional(),
  rev: z.number().int().nonnegative().optional(),
});

export const spawnAgentActionSchema = z.strictObject({
  kind: z.literal('spawnAgent'),
  ...actionCommon,
  goal: z.string().min(1),
  scope: workerRequestScopeSchema,
  role: z.enum(['investigate', 'operate', 'verify']),
});

export const joinAgentActionSchema = z.strictObject({
  kind: z.literal('joinAgent'),
  ...actionCommon,
  agentId: z.string().min(1),
});

export const cancelAgentActionSchema = z.strictObject({
  kind: z.literal('cancelAgent'),
  ...actionCommon,
  agentId: z.string().min(1),
});

export const invokePluginActionSchema = z.strictObject({
  kind: z.literal('invokePlugin'),
  ...actionCommon,
  /** Full dynamic tool name `mcp.<serverId>.<toolId>`. */
  toolId: z
    .string()
    .min(1)
    .regex(
      /^mcp\.[a-z0-9][a-z0-9_-]*\.[A-Za-z0-9][A-Za-z0-9_-]*$/u,
      'expected mcp.<server>.<tool>',
    ),
  args: z.record(z.string(), z.unknown()).default({}),
});

/**
 * Structured action (PRD §5.1-2). Free text never drives execution; this is the
 * only shape the guard accepts.
 */
export const agentActionSchema = z.discriminatedUnion('kind', [
  // 游戏动作层
  tapActionSchema,
  keyActionSchema,
  holdActionSchema,
  moveActionSchema,
  wheelActionSchema,
  dragActionSchema,
  chordActionSchema,
  acquireWindowActionSchema,
  discoverTargetsActionSchema,
  observeActionSchema,
  switchWindowActionSchema,
  releaseWindowActionSchema,
  waitActionSchema,
  queryStateActionSchema,
  screenshotActionSchema,
  fetchEvidenceActionSchema,
  doneActionSchema,
  buildToolActionSchema,
  verifyToolActionSchema,
  runToolActionSchema,
  rollbackToolActionSchema,
  spawnAgentActionSchema,
  joinAgentActionSchema,
  cancelAgentActionSchema,
  invokePluginActionSchema,
  // 通用执行层（TRD §5.13）：同一套护栏，更大的作用面
  ...hostActionSchema.options,
]);

export type AgentAction = z.infer<typeof agentActionSchema>;
export type TapAction = z.infer<typeof tapActionSchema>;
export type KeyAction = z.infer<typeof keyActionSchema>;
export type HoldAction = z.infer<typeof holdActionSchema>;
export type MoveAction = z.infer<typeof moveActionSchema>;
export type WheelAction = z.infer<typeof wheelActionSchema>;
export type DragAction = z.infer<typeof dragActionSchema>;
export type ChordAction = z.infer<typeof chordActionSchema>;
export type AcquireWindowAction = z.infer<typeof acquireWindowActionSchema>;
export type DiscoverTargetsAction = z.infer<typeof discoverTargetsActionSchema>;
export type ObserveAction = z.infer<typeof observeActionSchema>;
export type SwitchWindowAction = z.infer<typeof switchWindowActionSchema>;
export type ReleaseWindowAction = z.infer<typeof releaseWindowActionSchema>;
export type WaitAction = z.infer<typeof waitActionSchema>;
export type QueryStateAction = z.infer<typeof queryStateActionSchema>;
export type ScreenshotAction = z.infer<typeof screenshotActionSchema>;
export type FetchEvidenceAction = z.infer<typeof fetchEvidenceActionSchema>;
export type DoneAction = z.infer<typeof doneActionSchema>;
export type BuildToolAction = z.infer<typeof buildToolActionSchema>;
export type VerifyToolAction = z.infer<typeof verifyToolActionSchema>;
export type RunToolAction = z.infer<typeof runToolActionSchema>;
export type RollbackToolAction = z.infer<typeof rollbackToolActionSchema>;
export type SpawnAgentAction = z.infer<typeof spawnAgentActionSchema>;
export type JoinAgentAction = z.infer<typeof joinAgentActionSchema>;
export type CancelAgentAction = z.infer<typeof cancelAgentActionSchema>;
export type InvokePluginAction = z.infer<typeof invokePluginActionSchema>;

/* ---------------------------------------------------------------- ActOutput */

export const actOutputSchema = z.strictObject({
  action: agentActionSchema,
  /** Raw model text: Trace and diagnostics only, never a business input. */
  rawText: z.string(),
  usage: usageSchema,
  callId: z.string().min(1),
  /** Prompt-cache evidence for this call (Issue #47). */
  cache: cacheObservationSchema.optional(),
  /** Request-token estimate recorded before this call. */
  estimate: tokenEstimateSchema.optional(),
  /** Attempt ledger id for the provider send that produced this output (T08). */
  attemptId: z.string().min(1).optional(),
  /** Provider response id when reported (T08). */
  providerRequestId: z.string().min(1).nullable().optional(),
});

export type ActOutput = z.infer<typeof actOutputSchema>;

/* ------------------------------------------------------------ DecisionPackage */

/** One OCR hit inside the current observation layer. */
export type OcrHit = {
  text: string;
  region: Region;
  confidence?: number;
};

/** One resolved anchor inside the current observation layer. */
export type AnchorHit = {
  strategy: 'template' | 'ocr' | 'normalized' | 'fixed';
  label: string;
  point: RelPoint;
  confidence?: number;
};

/** Constraints layer: never compressed, never summarized (TRD §4.9). */
export type ConstraintsLayer = {
  systemPolicy: string;
  dangerousElements: string[];
  tools: ToolName[];
};

/** Goal layer: never compressed, only structured. */
export type GoalLayer = {
  goalText: string;
  taskGoalType: string;
  goalAssertions: Assertion[];
  /** Confirmed authorizations usable by this run. */
  authorizations: string[];
};

/** One Skill section loaded for this decision. */
export type SkillSection = {
  skillId: string;
  version: string;
  title: string;
  content: string;
  truncated: boolean;
};

/** Skill layer: only relevant sections plus the table of contents. */
export type SkillLayer = {
  sections: SkillSection[];
};

/** Current observation layer: latest frame only. */
export type ObservationLayer = {
  frame: FrameRef | null;
  anchors: AnchorHit[];
  ocr: OcrHit[];
  assertions: AssertionResult[];
  capturedAt: string;
};

/** One step of the recent trajectory as shown to the model. */
export type TrajectoryStep = {
  stepId: string;
  seq: number;
  actionKind: ToolName;
  result: 'success' | 'failed' | 'interrupted' | 'skipped';
  brief: string;
  evidence?: EvidenceRef[];
  /** Consecutive identical steps folded into this one (Issue #47). */
  repeatCount?: number;
};

/** Full tool output stored under `<dataRoot>/tool-results`, addressable by the model. */
export const toolArtifactRefSchema = z.strictObject({
  /** Relative to the data root; never absolute. For humans, not for `readFile`. */
  relPath: z.string().min(1),
  /**
   * Absolute path the model may pass to `readFile` (Issue #79). Present only when
   * the artifact is inside this run's allowed roots for both the lexical guard and
   * the executor's `realpath` fence; absent means human-readable only.
   */
  readPath: z.string().min(1).optional(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase hex sha256'),
});

export type ToolArtifactRef = z.infer<typeof toolArtifactRefSchema>;

/**
 * The latest tool result, shown to the model in full (bounded, tail-preserving)
 * instead of squeezing it into a trajectory brief. `summary` keeps the end of
 * the output — test failures and stack traces live there.
 */
export const toolResultSchema = z.strictObject({
  stepId: z.string().min(1),
  actionKind: toolNameSchema,
  ok: z.boolean(),
  /** Tail-preserving excerpt; bounded by the context assembler. */
  summary: z.string(),
  /** The excerpt dropped part of the output; the artifact holds all of it. */
  truncated: z.boolean(),
  artifact: toolArtifactRefSchema.optional(),
  /** True when an identical read hit the `path+mtime+size` cache. */
  cached: z.boolean().optional(),
  /** The earlier step whose result was reused. */
  cacheStepId: z.string().min(1).optional(),
  /** Failure code when `ok` is false. */
  errorCode: z.string().min(1).optional(),
});

export type ToolResult = z.infer<typeof toolResultSchema>;

/**
 * One earlier conversation round of the same session (TRD §4.9).
 * Derived from `StoredSession.items` plus that round's Trace; never model text.
 */
export const historyTurnSchema = z.strictObject({
  /** The round's user goal, verbatim. */
  goalText: z.string().min(1),
  taskGoalType: z.string().min(1).optional(),
  /** The round's recorded conclusion; absent when none was recorded. */
  conclusion: z
    .strictObject({
      terminal: terminalStateSchema,
      summary: z.string().min(1),
    })
    .optional(),
  /** The `done` reason from that round's Trace, when present. */
  closingReason: z.string().min(1).optional(),
  /** Last ≤6 tool-result summaries from the round's Trace, each ≤200 chars. */
  evidence: z.array(z.string().min(1).max(200)).max(6),
  runId: z.string().min(1).optional(),
  at: z.iso.datetime(),
});

export type HistoryTurn = z.infer<typeof historyTurnSchema>;

/** Session history layer: the seventh layer, 10% of the window when non-empty. */
export const historyLayerSchema = z.strictObject({
  /** Retained recent rounds, ascending by time; empty in window modes. */
  turns: z.array(historyTurnSchema),
  /** Summary of earlier rounds (≤300 tokens), merged into the first history user message. */
  summary: z.string().min(1).optional(),
  /** Estimated tokens, counted in the assembly budget. */
  tokens: z.number().int().nonnegative(),
  compressed: z.boolean(),
  /** Rounds dropped from the prompt; the raw session record still holds them. */
  droppedTurns: z.number().int().nonnegative(),
});

export type HistoryLayer = z.infer<typeof historyLayerSchema>;

export const EMPTY_HISTORY_LAYER: HistoryLayer = {
  turns: [],
  tokens: 0,
  compressed: false,
  droppedTurns: 0,
};

/** Trajectory layer: recent steps, at most two summaries, and the latest tool result. */
export type TrajectoryLayer = {
  steps: TrajectoryStep[];
  summaries: string[];
  toolResult?: ToolResult;
};

/** Six-layer decision package plus the session history layer (TRD §4.9). */
export type DecisionPackage = {
  /** Budgeted local recall, advisory only. Never participates in authorization. */
  advisoryMemory?: readonly string[];
  constraints: ConstraintsLayer;
  goal: GoalLayer;
  skill: SkillLayer;
  ledger: StateLedger;
  observation: ObservationLayer;
  trajectory: TrajectoryLayer;
  history: HistoryLayer;
};

/* ------------------------------------------------------------- ModelPort IO */

export type CallOptions = {
  signal: AbortSignal;
  timeoutMs: number;
  /** Parse retry budget: at most one retry (TRD §4.8). */
  parseRetries: 0 | 1;
  /** Session scope for provider-side prompt-cache routing (never a secret). */
  sessionId?: string;
  /**
   * T08 attempt accounting: reserve before every actual provider send and
   * settle once after it, including parse and network retries.
   */
  accounting?: ModelCallAccounting;
};

export type DecisionInput = {
  /** work / explore / …: the system prompt and whitelist branch on this. */
  mode: RunMode;
  package: DecisionPackage;
  tools: ToolName[];
  lastResult?: VerifyResult;
};

/** Stage-narrative summary only; never rewrites constraints, goal or ledger (TRD §4.9). */
export type SummaryInput = {
  steps: TrajectoryStep[];
  previousSummaries: string[];
  maxTokens: number;
};

export type SummaryOutput = {
  text: string;
  usage: Usage;
  callId: string;
  /** True when the caller must fall back to deterministic trimming. */
  degraded: boolean;
  cache?: CacheObservation;
  estimate?: TokenEstimate;
  /** Attempt ledger id for the provider send that produced this output (T08). */
  attemptId?: string;
  /** Provider response id when reported (T08). */
  providerRequestId?: string | null;
};

export interface ModelPort {
  readonly profile: ModelProfile;
  act(input: DecisionInput, opts: CallOptions): Promise<ActOutput>;
  summarize(input: SummaryInput, opts: CallOptions): Promise<SummaryOutput>;
}
