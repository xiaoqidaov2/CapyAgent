import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import type { FrameRef, RelPoint, SideEffectLevel, TerminalState } from '../../contracts/common.js';
import { frameRefSchema } from '../../contracts/common.js';
import type {
  DevicePort,
  DragOptions,
  EnvFingerprint,
  Frame,
  InputDispatchResult,
  InputOptions,
  WindowState,
} from '../../contracts/device.js';
import {
  CAPYAGENT_TOOL_VERSION,
  type Effect,
  effectSchema,
  MAX_APPROVAL_TTL_MS,
} from '../../contracts/effect.js';
import { CapyAgentError, ERROR, type ErrorCode, messageOf } from '../../contracts/errors.js';
import { type ExecutionRef, executionRefSchema } from '../../contracts/execution.js';
import type { FileReadResult, HostAction, HostPolicy, HostPort } from '../../contracts/host.js';
import { HOST_ACTION_KINDS } from '../../contracts/host.js';
import type { MemoryRecall } from '../../contracts/memory.js';
import type {
  ActOutput,
  AgentAction,
  AnchorHit,
  CacheObservation,
  CallOptions,
  ConstraintsLayer,
  GoalLayer,
  HistoryLayer,
  ModelPort,
  OcrHit,
  SkillLayer,
  TokenEstimate,
  ToolName,
  ToolResult,
  TrajectoryStep,
  Usage,
} from '../../contracts/model.js';
import { agentActionSchema, TOOL_NAMES } from '../../contracts/model.js';
import type {
  BudgetSnapshot,
  FrameStability,
  LedgerDiff,
  PendingSideEffect,
  RunCheckpoint,
  RunEvent,
  RunProgress,
  RunRequest,
  RunState,
  RunStepCounts,
  StateLedger,
  VerifyResult,
  WorkspaceContext,
} from '../../contracts/run.js';
import type { RecordedAction, RecordedTarget, TraceHostAction } from '../../contracts/trace.js';
import type { SpawnAgentRequest, WorkerRef, WorkerResult } from '../../contracts/worker.js';
import type { Assertion, AssertionResult, TargetAnchor } from '../../contracts/workflow.js';
import { observationSemanticDigest, type RunContext } from '../run-context.js';
import type { FileActionJournal } from '../trace/checkpoint.js';
import { markOtelToolSpanFailed, withOtelSpan } from '../trace/otel.js';
import {
  type AttemptBudgetSnapshot,
  AttemptLedger,
  type AttemptOutcome,
  accountOutcome,
  ceilingSchema as attemptCeilingSchema,
  attemptLedgerPaths,
  attemptOutcomeSchema,
  type Ceiling,
  type LedgerAttempt,
  projectBudgetSnapshot,
  type SettlementAccounting,
} from './attempt-ledger.js';
import {
  assembleDecisionPackage,
  type ContextInput,
  type ContextResult,
  MAX_STAGE_SUMMARIES,
  MAX_STAGE_SUMMARY_TOKENS,
  type ObservationRecord,
  recompressAfterContextOverflow,
  sanitizeSummaryText,
  truncateText,
} from './context.js';
import type { LoopControlChannel, StepCancelRequest } from './control.js';
import { checkPathFence, checkShellCommand } from './host-guard.js';
import { ledgerDigest, sha256, stableStringify } from './integrity.js';
import { NoProgressDetector } from './no-progress.js';
import type { PlanModeController } from './plan-mode.js';
import type {
  ArtifactStore,
  Clock,
  LoopPorts,
  ProbeOutcome,
  WindowAttachPort,
  WindowStateQuery,
  WorkspaceProbe,
} from './ports.js';
import {
  isTerminalState,
  nextState,
  RUN_TRANSITIONS,
  type RunTrigger,
  type TransitionContext,
} from './state.js';
import {
  briefOf,
  formatDeleteResult,
  formatListDirResult,
  formatMakeDirResult,
  formatMoveResult,
  formatPatchResult,
  formatReadResult,
  formatSearchResult,
  formatShellResult,
} from './tool-result.js';

/**
 * Agent loop (TRD §4.1–§4.10A). Every state change goes through `nextState()`;
 * the loop owns no business intelligence, only validation, dispatch, recording
 * and the terminate check.
 *
 * Deliberate readings of the registered table:
 *
 * - A verification failure ends the round and re-enters `Observing`; it never
 *   goes back to `Acting` directly (TRD §4.10A).
 * - A failed decision (timeout, auth, request, unparseable action) uses the only
 *   registered `Deciding → Failed` edge, `decision_parse_failed`; the actual
 *   error code rides on the event and the run result.
 * - An observation/guard failure has no direct `Failed` edge. Observation
 *   failures route through `Deciding` (the only live-state edge into `Failed`);
 *   guard failures commit through `Verifying` and then `unrecoverable`.
 * - `run.started` needs the environment fingerprint, which only probing can
 *   produce; probing therefore runs before the event is emitted, and a probe
 *   that never yields a fingerprint ends without `run.started`.
 */

export type ObservationRead = {
  anchors: AnchorHit[];
  ocr: OcrHit[];
  ledger: StateLedger;
  ledgerDiff: LedgerDiff[];
};

/** Frame analysis owned by the observation layer (anchors, OCR, ledger update). */
export interface ObservationPort {
  read(args: {
    request: RunRequest;
    frame: Frame;
    ledger: StateLedger;
    signal: AbortSignal;
  }): Promise<ObservationRead>;
}

export type ReplayDecision = {
  action: AgentAction;
  source: 'workflow' | 'human';
  callId?: string;
};

/** Deterministic decision source for rerun/record runs; never calls a model. */
export interface ReplaySource {
  next(args: {
    runId: string;
    stepId: string;
    stepIndex: number;
    request: RunRequest;
    previousVerifyPassed?: boolean;
  }): Promise<ReplayDecision | undefined>;
}

/** Ledger surface the loop consumes for run usage and attempt accounting. */
export type LoopAttemptLedger = Pick<
  AttemptLedger,
  | 'reserve'
  | 'settle'
  | 'recordStep'
  | 'pause'
  | 'resume'
  | 'snapshot'
  | 'listAttempts'
  | 'reconcile'
>;

/** Model-visible target reference projected by composeRun's CrossPlaneTools. */
export type CrossPlaneTargetOutcome = {
  readonly targetId: string;
  readonly kind?: string | undefined;
  readonly label?: string | undefined;
  readonly authorized?: boolean | undefined;
  readonly source?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly launchEffect?: unknown;
};

export type CrossPlaneLeaseOutcome = {
  readonly leaseId: string;
  readonly targetId?: string | undefined;
  readonly mode?: string | undefined;
  readonly label?: string | undefined;
  readonly generation?: number | undefined;
  readonly scopeRev?: number | undefined;
  readonly expiresAt?: string | undefined;
};

export type CrossPlaneObservationRef = {
  readonly observationId: string;
  readonly kind?: string | undefined;
  readonly label?: string | undefined;
  readonly capturedAt?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly evidenceHash?: string | undefined;
  readonly generation?: number | undefined;
  readonly scopeRev?: number | undefined;
  readonly leaseId?: string | undefined;
  readonly targetId?: string | undefined;
};

export type CrossPlaneToolOutcome = {
  readonly kind: string;
  readonly status?: string | undefined;
  readonly targets?: readonly CrossPlaneTargetOutcome[] | undefined;
  readonly selectedTargetId?: string | undefined;
  readonly reason?: string | undefined;
  readonly selectionReason?: string | undefined;
  readonly lease?: CrossPlaneLeaseOutcome | undefined;
  readonly launched?: boolean | undefined;
  readonly summary?: string | undefined;
  readonly leaseId?: string | undefined;
  readonly observation?: CrossPlaneObservationRef | undefined;
  readonly anchors?: readonly AnchorHit[] | undefined;
  readonly ocr?: readonly OcrHit[] | undefined;
  readonly frameRef?:
    | { readonly sha256: string; readonly width: number; readonly height: number }
    | undefined;
  readonly expiresInMs?: number | undefined;
  readonly released?: boolean | undefined;
};

export type CrossPlaneDispatchInput = {
  readonly leaseId: string;
  readonly observation: string | { readonly observationId: string };
  readonly action:
    | {
        readonly kind: 'tap';
        readonly point: { readonly x: number; readonly y: number };
        readonly options?: InputOptions | undefined;
      }
    | {
        readonly kind: 'key';
        readonly keys: readonly string[];
        readonly options?: InputOptions | undefined;
      }
    | {
        readonly kind: 'drag';
        readonly from: { readonly x: number; readonly y: number };
        readonly to: { readonly x: number; readonly y: number };
        readonly options?: DragOptions | undefined;
      };
  readonly actionDigest?: string | undefined;
  readonly sideEffect?: SideEffectLevel | undefined;
  readonly reason?: string | undefined;
  readonly expectedPost?: readonly Assertion[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stepId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
};

export type CrossPlaneDispatchOutcome = {
  readonly ok?: boolean | undefined;
  readonly verified?: boolean | undefined;
  readonly dispatched?: boolean | undefined;
  readonly classification?: string | undefined;
  readonly reason?: string | undefined;
  readonly dispatchCount?: number | undefined;
  readonly leaseId?: string | undefined;
  readonly observation?: CrossPlaneObservationRef | undefined;
  readonly verdict?:
    | {
        readonly passed?: boolean | undefined;
        readonly results?: readonly AssertionResult[] | undefined;
        readonly stale?: boolean | undefined;
        readonly reason?: string | undefined;
      }
    | undefined;
  readonly plan?: unknown;
  readonly input?: InputDispatchResult | undefined;
};

/** Server-validated cross-plane tool facade from composeRun (structural port). */
export type CrossPlaneToolPort = {
  execute(request: unknown, signal?: AbortSignal): Promise<CrossPlaneToolOutcome>;
  captureForVerification(leaseId: string, signal: AbortSignal): Promise<Frame>;
  dispatch?(request: CrossPlaneDispatchInput): Promise<CrossPlaneDispatchOutcome>;
};

/** Workspace tool facade (T14); the store owns T06 authorization for each process/file effect. */
export type WorkToolPort = {
  buildTool(spec: unknown, signal?: AbortSignal): Promise<unknown>;
  verifyTool(id: string, version: number | string, signal?: AbortSignal): Promise<unknown>;
  runTool(
    id: string,
    version: number | string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<unknown>;
  rollbackTool(id: string, version: number | string, signal?: AbortSignal): Promise<unknown>;
};

/** Subagent broker facade (T19/T20). */
export type WorkerToolPort = {
  spawnAgent(input: SpawnAgentRequest): Promise<WorkerRef>;
  joinAgent(agentId: string): Promise<WorkerResult>;
  cancelAgent(agentId: string, reason?: string): Promise<void>;
};

/** Plugin invocation result as consumed by the loop (untrusted evidence only). */
export type PluginToolOutcome = {
  readonly ok: boolean;
  readonly summary: string;
  readonly truncated?: boolean;
  readonly artifact?: ToolResult['artifact'];
  readonly errorCode?: string;
  readonly errorDetail?: string;
  readonly dispatched?: boolean;
};

/** MCP/plugin invocation facade (T22); PluginHost owns per-call T06 authorization. */
export type PluginToolPort = {
  invokePlugin(toolId: string, args: unknown, signal?: AbortSignal): Promise<PluginToolOutcome>;
};

export type LoopDependencies = {
  ports: LoopPorts;
  model: ModelPort;
  device: DevicePort;
  observer: ObservationPort;
  /** Root attempt ledger shared by the run (and subagents); opened by the caller. */
  ledger?: LoopAttemptLedger;
  /** 通用执行端口（TRD §5.13）；未注入时 host 动作在护栏被拒，不会静默成功。 */
  host?: HostPort;
  /** `work` runs only: the filesystem workspace precheck (TRD §3.9A rule 2). */
  workspaceProbe?: WorkspaceProbe;
  /** Full tool output store; the model only receives a bounded excerpt. */
  artifacts?: ArtifactStore;
  /** 通用执行层的允许根与相对路径起点；未声明时文件动作 fail-closed。 */
  hostPolicy?: Pick<HostPolicy, 'allowedRoots' | 'cwd'>;
  /** Read-only window query; defaults to `device.queryWindowState()`. */
  windowState?: WindowStateQuery;
  resolveVisualAnchor?: (
    target: TargetAnchor,
    signal: AbortSignal,
    observation: { leaseId: string; frameSha256: string },
  ) => Promise<TapResolution>;
  foregroundLeaseId?: string;
  /** Runtime side-effect escalation (TRD §4.4); defaults to the action kind floor. */
  resolveSideEffect?: (action: AgentAction) => SideEffectLevel;
  /** Required for `rerun` and `record`; the loop never calls the model then. */
  replay?: ReplaySource;
  /** Unified execution plane (0.2.0): observations, bindings, leases, budget. */
  context?: RunContext;
  /** Work runs: resolve → authorize → claim a window at run time. */
  attachWindow?: WindowAttachPort;
  /** Unified cross-plane facade (composeRun): targets, leases, observations and input. */
  crossPlane?: CrossPlaneToolPort;
  /** Confirmed, scoped facts recalled for this run (advisory context only). */
  memory?: MemoryRecall;
  /** Plan mode: gate every producing effect behind a confirmed plan revision. */
  planMode?: PlanModeController;
  /** Workspace build/test/run/rollback tool port (T14). */
  workTools?: WorkToolPort;
  /** Subagent broker port (T19/T20). */
  workers?: WorkerToolPort;
  /** MCP/plugin invocation port (T22). */
  pluginHost?: PluginToolPort;
};

export type LoopResume = {
  /** Checkpoint the run continues from; ledger, counters and budget come from it. */
  checkpoint: RunCheckpoint;
  /** Meter start so `durationMs` continues instead of restarting (TRD §4.6). */
  budgetStartedAt: number;
};

export type LoopRunOptions = {
  /** Interactive work keeps the same dispatcher and a durable write-ahead journal. */
  guiWork?: {
    readonly readLeaseId: string | undefined;
    readonly onLeaseChange: (leaseId: string | undefined) => void;
  };
  chat?: {
    readonly journal: FileActionJournal;
    readonly explicitImageTokens?: number;
    readonly previous?: {
      steps: TrajectoryStep[];
      summaries: string[];
      toolResult?: ToolResult;
      externalEffects: boolean;
    };
    readonly onTool: (tool: ToolResult) => void;
    readonly preview: (action: AgentAction) => string | undefined;
    readonly continuity: (
      checkpoint: RunCheckpoint,
    ) => Promise<NonNullable<RunCheckpoint['continuity']>>;
  };
  strictReplay?: boolean;
  entryAssertions?: Assertion[];
  foreground?: (dispatch: () => Promise<InputDispatchResult>) => Promise<InputDispatchResult>;
  signal: AbortSignal;
  runId?: string;
  /** Rebuild an existing run instead of starting a new one (Issue #40). */
  resume?: LoopResume;
  modelTimeoutMs?: number;
  assertionTimeoutMs?: number;
  /** Pause after an input action before the verification capture. */
  settleMs?: number;
  /**
   * 后置帧等待「画面先变化、再稳定」的上限（Issue #30）。
   * 缺省 1000ms。设 0 表示退回动作后立即截图。
   */
  stableFrameTimeoutMs?: number;
  /** 稳定帧轮询间隔；缺省沿用设备默认。 */
  stableFramePollIntervalMs?: number;
  progressFields?: readonly string[];
  noProgressWindowSteps?: number;
  maxDispatchRetries?: number;
  trajectoryLimit?: number;
  /**
   * Stage compression: once at least this many steps have fallen out of the
   * recent window, summarize them (Issue #47). Defaults to `trajectoryLimit`.
   */
  summaryEverySteps?: number;
  systemPolicy?: string;
  skill?: SkillLayer;
  /** Earlier rounds of this session (TRD §4.9); window modes leave it empty. */
  history?: HistoryLayer;
  /** `work` only: the workspace the composition root built from the allowed roots. */
  workspace?: WorkspaceContext;
  /** Root attempt ledger; takes precedence over `runDir` and the transient fallback. */
  ledger?: LoopAttemptLedger;
  /** Directory holding attempts.jsonl/budget.json; opened and reconciled at run start. */
  runDir?: string;
  /** Execution principal for attempt refs; defaults to the RunContext owner. */
  agentId?: string;
  /** 服务层控制面；未注入时循环仍可独立运行（CLI、测试）。 */
  control?: LoopControlChannel;
  /** 运行中进度（每轮提交、暂停/恢复、结束前）；服务层据此拼 runSnapshot。 */
  onProgress?: (progress: RunProgress) => void;
};

export type LoopResult = {
  runId: string;
  terminal: TerminalState;
  reason?: string;
  errorCode?: ErrorCode;
  /** `act` invocations; parse retries inside the adapter are not separate calls. */
  modelCalls: number;
  steps: number;
  budget: BudgetSnapshot;
  ledger: StateLedger;
  pendingSideEffects: PendingSideEffect[];
  /** Set when this result came from a checkpoint rebuild. */
  resumedFrom?: number;
};

type GuardCheck =
  | 'tool_whitelist'
  | 'path_fence'
  | 'command_policy'
  | 'coordinate_bounds'
  | 'dangerous_authorization'
  | 'window_state';

type GuardOutcome =
  | { kind: 'pass'; effectiveSideEffect: SideEffectLevel; point?: RelPoint }
  | {
      kind: 'reject';
      check: GuardCheck;
      code: ErrorCode;
      detail?: string;
      effectiveSideEffect: SideEffectLevel;
    }
  | { kind: 'authorize'; effectiveSideEffect: SideEffectLevel; point?: RelPoint };

type DispatchOutcome =
  | { kind: 'sent'; dispatchMs: number }
  | { kind: 'unknown'; dispatchMs: number }
  | { kind: 'failed'; code: ErrorCode; dispatchMs: number }
  /** A host tool raised a recoverable error; the result is fed back to the model. */
  | { kind: 'tool_failed'; code: ErrorCode; dispatchMs: number; notSent?: boolean }
  /** cancelStep ended a wait before any input left the process (boundary B). */
  | { kind: 'cancelled'; dispatchMs: number };

export type TapResolution =
  | { kind: 'point'; point: RelPoint }
  | { kind: 'missing' }
  | { kind: 'out_of_bounds' };

let runSequence = 0;

type TransientLedgerEntry = {
  attemptId: string;
  ref: ExecutionRef;
  ceiling: Ceiling;
  reservedAt: string;
  outcome?: AttemptOutcome;
  accounting?: SettlementAccounting;
  settledAt?: string;
};

/**
 * Legacy-caller fallback: the same root accounting semantics in memory when a
 * run is invoked without an injected ledger or run directory (old tests and
 * embedders). Production composition always supplies a persistent ledger.
 */
class TransientAttemptLedger implements LoopAttemptLedger {
  private readonly clock: Clock;
  private readonly startedAt: number;
  private readonly baselineTokens: number;
  private readonly baselineCostUsd: number | null;
  private readonly baselineCostUnknown: boolean;
  private readonly entries = new Map<string, TransientLedgerEntry>();
  private stepsUsed: number;
  private pausedMs = 0;
  private pauseStartedAt: number | null = null;
  private sequence = 0;

  constructor(options: {
    clock: Clock;
    startedAt: number;
    baseline?: { budget: BudgetSnapshot; modelCalls: number };
  }) {
    this.clock = options.clock;
    this.startedAt = options.startedAt;
    this.stepsUsed = options.baseline?.budget.stepsUsed ?? 0;
    this.baselineTokens = options.baseline?.budget.tokensUsed ?? 0;
    this.baselineCostUsd = options.baseline?.budget.costUsed ?? null;
    this.baselineCostUnknown =
      this.baselineCostUsd === null &&
      (this.baselineTokens > 0 || (options.baseline?.modelCalls ?? 0) > 0);
  }

  private projectSnapshot(now: number): AttemptBudgetSnapshot {
    const pendingReconciliation: string[] = [];
    const category = {
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    };
    let openAttempts = 0;
    let settledAttempts = 0;
    let unknownTokenAttempts = 0;
    let unknownCostAttempts = 0;
    let tokensUsed = this.baselineTokens;
    let knownSubtotal = this.baselineCostUsd ?? 0;
    let reservedTokens = 0;
    let overdrawn = false;

    for (const entry of this.entries.values()) {
      const ceiling = entry.ceiling;
      const ceilingTokens = ceiling.maxInputTokens + ceiling.maxOutputTokens;
      if (entry.accounting === undefined) {
        openAttempts += 1;
        reservedTokens += ceilingTokens;
        pendingReconciliation.push(entry.attemptId);
        continue;
      }
      settledAttempts += 1;
      const accounting = entry.accounting;
      if (accounting.tokenAccounting === 'known') {
        const total = accounting.totalTokens ?? 0;
        tokensUsed += total;
        category.uncachedInputTokens += accounting.uncachedInputTokens ?? 0;
        category.cacheReadTokens += accounting.cacheReadTokens ?? 0;
        category.cacheWriteTokens += accounting.cacheWriteTokens ?? 0;
        category.outputTokens += accounting.outputTokens ?? 0;
        if (total > ceilingTokens) overdrawn = true;
      } else {
        unknownTokenAttempts += 1;
        reservedTokens += accounting.conservativeHoldTokens;
      }
      if (accounting.costAccounting === 'known') {
        knownSubtotal += accounting.costUsd ?? 0;
      } else {
        unknownCostAttempts += 1;
      }
      if (accounting.pendingReconciliation) pendingReconciliation.push(entry.attemptId);
    }

    const activePause = this.pauseStartedAt === null ? 0 : Math.max(0, now - this.pauseStartedAt);
    const durationMs = Math.max(0, Math.floor(now - this.startedAt - this.pausedMs - activePause));
    const costUsed =
      this.baselineCostUnknown ||
      openAttempts > 0 ||
      unknownCostAttempts > 0 ||
      (settledAttempts === 0 && this.baselineCostUsd === null)
        ? null
        : knownSubtotal;
    return {
      stepsUsed: this.stepsUsed,
      durationMs,
      tokensUsed,
      costUsed,
      attempts: this.entries.size,
      settledAttempts,
      openAttempts,
      unknownTokenAttempts,
      unknownCostAttempts,
      pendingReconciliation,
      tokensByCategory: category,
      knownSubtotal,
      reservedTokens,
      overdrawn,
    };
  }

  async reserve(ref: ExecutionRef, ceiling: Ceiling): Promise<string> {
    const parsedRef = executionRefSchema.safeParse(ref);
    if (!parsedRef.success) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid execution ref');
    }
    const parsedCeiling = attemptCeilingSchema.safeParse(ceiling);
    if (!parsedCeiling.success) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid attempt ceiling');
    }
    const now = this.clock.now();
    const attemptId = `attempt-transient-${++this.sequence}`;
    this.entries.set(attemptId, {
      attemptId,
      ref: parsedRef.data,
      ceiling: parsedCeiling.data,
      reservedAt: new Date(now).toISOString(),
    });
    return attemptId;
  }

  async settle(attemptId: string, outcome: AttemptOutcome): Promise<AttemptBudgetSnapshot> {
    const entry = this.entries.get(attemptId);
    if (entry === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `cannot settle unknown attempt ${attemptId}`,
      );
    }
    const now = this.clock.now();
    if (entry.accounting !== undefined) return this.projectSnapshot(now);
    const parsedOutcome = attemptOutcomeSchema.safeParse(outcome);
    if (!parsedOutcome.success) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid attempt outcome');
    }
    entry.outcome = parsedOutcome.data;
    entry.accounting = accountOutcome(parsedOutcome.data, entry.ceiling);
    entry.settledAt = new Date(now).toISOString();
    return this.projectSnapshot(now);
  }

  async recordStep(count = 1): Promise<void> {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'step count must be non-negative');
    }
    this.stepsUsed += count;
  }

  async pause(): Promise<void> {
    if (this.pauseStartedAt !== null) return;
    this.pauseStartedAt = this.clock.now();
  }

  async resume(): Promise<void> {
    if (this.pauseStartedAt === null) return;
    this.pausedMs += Math.max(0, this.clock.now() - this.pauseStartedAt);
    this.pauseStartedAt = null;
  }

  async snapshot(): Promise<AttemptBudgetSnapshot> {
    return this.projectSnapshot(this.clock.now());
  }

  async listAttempts(): Promise<LedgerAttempt[]> {
    return Array.from(
      this.entries.values(),
      (entry): LedgerAttempt => ({
        attemptId: entry.attemptId,
        ref: entry.ref,
        ceiling: entry.ceiling,
        reservedAt: entry.reservedAt,
        status: entry.accounting === undefined ? 'open' : 'settled',
        settledAt: entry.settledAt ?? null,
        outcome: entry.outcome ?? null,
        accounting: entry.accounting ?? null,
        pendingReconciliation: entry.accounting?.pendingReconciliation ?? true,
      }),
    );
  }

  async reconcile(): Promise<AttemptBudgetSnapshot> {
    return this.snapshot();
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function resolveRunLedger(
  deps: LoopDependencies,
  options: LoopRunOptions,
  runId: string,
  startedAt: string,
): Promise<LoopAttemptLedger> {
  const injected = deps.ledger ?? options.ledger;
  if (injected !== undefined) {
    if (options.resume !== undefined) await injected.reconcile();
    return injected;
  }
  const clock = deps.ports.clock;
  if (options.runDir !== undefined) {
    const paths = attemptLedgerPaths(options.runDir);
    if (options.resume !== undefined) {
      const [hasAttempts, hasBudget] = await Promise.all([
        pathExists(paths.attemptsPath),
        pathExists(paths.budgetPath),
      ]);
      if (!hasAttempts && !hasBudget) {
        throw new CapyAgentError(
          ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
          `run ${runId} has a legacy checkpoint without attempts.jsonl under ${paths.dir}; refusing to silently zero or double-count usage`,
        );
      }
    }
    return AttemptLedger.open({
      runDir: options.runDir,
      clock,
      runId,
      startedAt: options.resume?.budgetStartedAt ?? Date.parse(startedAt),
    });
  }
  const baseline =
    options.resume === undefined
      ? undefined
      : {
          budget: options.resume.checkpoint.budget,
          modelCalls: options.resume.checkpoint.workflowState.counters.modelCalls ?? 0,
        };
  return new TransientAttemptLedger({
    clock,
    startedAt: options.resume?.budgetStartedAt ?? Date.parse(startedAt),
    ...(baseline === undefined ? {} : { baseline }),
  });
}

function nowIso(clock: { now(): number }): string {
  return new Date(clock.now()).toISOString();
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError');
}

function codeOf(error: unknown): ErrorCode | undefined {
  return error instanceof CapyAgentError ? error.code : undefined;
}

/**
 * 信号已中止时，调用方已经拿到 AbortError，不再等底层调用。但设备/模型可能在
 * 随后以取消错误拒绝；必须给那个 promise 挂一个拒绝处理器，否则迟到的
 * `DEVICE_CANCELLED` 会成为 unhandledRejection 并结束进程（GUI 停止走查的根因）。
 */
function consumeLateRejection(promise: Promise<unknown>): void {
  promise.then(
    () => undefined,
    () => undefined,
  );
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    consumeLateRejection(promise);
    return Promise.reject(abortError());
  }
  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(abortError());
  signal.addEventListener('abort', onAbort, { once: true });
  const settle = (): void => signal.removeEventListener('abort', onAbort);
  promise.then(
    (value) => {
      settle();
      resolve(value);
    },
    (error: unknown) => {
      settle();
      reject(error);
    },
  );
  return raced;
}

function emptyUsage(): Usage {
  return { inputTokens: null, outputTokens: null, imageCount: null, costUsd: null };
}

function emptyLedger(): StateLedger {
  return { schemaVersion: 1, entries: {}, pendingSideEffects: [] };
}

function transitionReason(from: RunState, trigger: RunTrigger): string {
  const rule = RUN_TRANSITIONS.find(
    (candidate) =>
      candidate.trigger === trigger &&
      (candidate.from === from ||
        (candidate.from === 'anyNonTerminal' &&
          !isTerminalState(from) &&
          !((candidate.except ?? []) as readonly RunState[]).includes(from))),
  );
  return rule?.reason ?? trigger;
}

const EXPLORATORY_TOOLS: ReadonlySet<ToolName> = new Set([
  'screenshot',
  'queryState',
  'fetchEvidence',
  'wait',
  'done',
]);

/**
 * `work` tool whitelist (0.2.0 unified plane): host actions + `done` + runtime
 * target acquisition + window observation/input once a lease is held. Game
 * actions still require a bound probe outcome in the guard.
 */
export const WORK_TOOL_NAMES: readonly ToolName[] = [
  ...HOST_ACTION_KINDS,
  'acquireWindow',
  'discoverTargets',
  'observe',
  'switchWindow',
  'releaseWindow',
  'screenshot',
  'tap',
  'key',
  'hold',
  'move',
  'wheel',
  'drag',
  'chord',
  'wait',
  'queryState',
  'fetchEvidence',
  'done',
  'buildTool',
  'verifyTool',
  'runTool',
  'rollbackTool',
  'spawnAgent',
  'joinAgent',
  'cancelAgent',
  'invokePlugin',
];

// Work chat has no unleased global input or implicit capture. Use observe and lease-bound dispatch.
function isChatTool(tool: ToolName, plugins: boolean): boolean {
  switch (tool) {
    case 'osClick':
    case 'osKey':
    case 'screenshot':
    case 'queryState':
    case 'fetchEvidence':
    case 'wait':
    case 'hold':
    case 'move':
    case 'wheel':
    case 'chord':
      return false;
    case 'invokePlugin':
      return plugins;
    default:
      return true;
  }
}

const WORK_TOOL_ALLOWED: Readonly<Record<string, true>> = Object.fromEntries(
  WORK_TOOL_NAMES.map((kind) => [kind, true]),
) as Record<string, true>;

const DELEGATED_TOOL_KINDS: Readonly<Record<string, true>> = {
  buildTool: true,
  verifyTool: true,
  runTool: true,
  rollbackTool: true,
  spawnAgent: true,
  joinAgent: true,
  cancelAgent: true,
  invokePlugin: true,
};

const DELEGATED_SIDE_EFFECT_FLOOR: Readonly<Record<string, SideEffectLevel>> = {
  buildTool: 'dangerous',
  verifyTool: 'dangerous',
  runTool: 'dangerous',
  rollbackTool: 'dangerous',
  spawnAgent: 'irreversible',
  joinAgent: 'readOnly',
  cancelAgent: 'reversible',
  invokePlugin: 'irreversible',
};

const SIDE_EFFECT_RANK: Record<SideEffectLevel, number> = {
  readOnly: 0,
  reversible: 1,
  irreversible: 2,
  dangerous: 3,
};

/** 动作类型中真正向设备/系统发送输入的集合（取消边界 C 的判据）。 */
const INPUT_ACTION_KINDS: Readonly<Record<string, true>> = {
  tap: true,
  key: true,
  hold: true,
  move: true,
  wheel: true,
  drag: true,
  chord: true,
  launchApp: true,
  shell: true,
  writeFile: true,
  applyPatch: true,
  deletePath: true,
  movePath: true,
  makeDir: true,
  osClick: true,
  osKey: true,
  clipboardWrite: true,
};

/** Cross-plane control actions are server-validated refs, never raw identities. */
const CROSS_PLANE_CONTROL_KINDS: Readonly<Record<string, true>> = {
  discoverTargets: true,
  observe: true,
  switchWindow: true,
  releaseWindow: true,
};

const CROSS_PLANE_DISPATCH_KINDS: Readonly<Record<string, true>> = {
  tap: true,
  key: true,
  drag: true,
};

/**
 * 通用执行层的最低副作用等级（PRD §5.2、TRD §5.13）：shell 与写文件恒为
 * `dangerous`；读文件/列目录/读剪贴板恒为 `readOnly`。
 */
const HOST_ACTION_FLOOR: Record<string, SideEffectLevel> = {
  launchApp: 'reversible',
  shell: 'dangerous',
  readFile: 'readOnly',
  writeFile: 'dangerous',
  applyPatch: 'dangerous',
  deletePath: 'dangerous',
  movePath: 'dangerous',
  makeDir: 'reversible',
  searchFiles: 'readOnly',
  listDir: 'readOnly',
  osClick: 'reversible',
  osKey: 'reversible',
  clipboardRead: 'readOnly',
  clipboardWrite: 'reversible',
};

/**
 * 即使动作声明为 `reversible`，也必须逐次授权：启动程序与系统级输入默认需要
 * 用户确认（TRD §5.13）。当前版本没有「显式无人值守策略」配置，故一律要授权。
 */
const HOST_ALWAYS_AUTHORIZE: Record<string, true> = {
  launchApp: true,
  osClick: true,
  osKey: true,
};

/**
 * Same-action authorization refusals allowed before the run stops asking
 * (Issue #88). A refusal is a decision, not a transient failure: re-proposing
 * the exact same action must not turn the safety gate into an endless
 * confirmation loop, and the user must never be asked a third time.
 */
export const AUTHORIZATION_DENIAL_LIMIT = 2;

/**
 * Model-facing reason for a refused dangerous action. It rides on the step's
 * ToolResult (and therefore the Trace), so the next decision sees both why the
 * step failed and that the same action must not be retried.
 */
function denialNoticeOf(action: AgentAction, digest: string, retryLimit: boolean): string {
  const ref = `digest ${digest.slice(0, 12)}`;
  if (retryLimit) {
    return `authorization refused again (AUTHORIZATION_REQUIRED) for the same ${action.kind} action (${ref}); the run stops instead of asking a third time.`;
  }
  return `authorization refused (AUTHORIZATION_REQUIRED) for this ${action.kind} action (${ref}); the user did not approve it. Do not retry the same action; choose a different approach.`;
}

function defaultSideEffect(action: AgentAction): SideEffectLevel {
  const delegatedFloor = DELEGATED_SIDE_EFFECT_FLOOR[action.kind];
  if (delegatedFloor !== undefined) {
    return SIDE_EFFECT_RANK[action.sideEffect] > SIDE_EFFECT_RANK[delegatedFloor]
      ? action.sideEffect
      : delegatedFloor;
  }
  if (action.kind === 'acquireWindow') {
    // Server-ref acquisition asks composeRun to authorize any concrete launch;
    // the model-supplied descriptor cannot grant itself an effect.
    if (action.targetId !== undefined) return 'readOnly';
    return action.launchIfMissing === true ? 'dangerous' : 'reversible';
  }
  if (
    action.kind === 'discoverTargets' ||
    action.kind === 'observe' ||
    action.kind === 'switchWindow' ||
    action.kind === 'releaseWindow'
  ) {
    return 'readOnly';
  }
  if (EXPLORATORY_TOOLS.has(action.kind)) return 'readOnly';
  // A tap or key always changes game state, so `readOnly` is never truthful.
  const floor: SideEffectLevel =
    HOST_ACTION_FLOOR[action.kind] ??
    (action.sideEffect === 'readOnly' ? 'reversible' : action.sideEffect);
  return SIDE_EFFECT_RANK[action.sideEffect] > SIDE_EFFECT_RANK[floor] ? action.sideEffect : floor;
}

/** The stable system-policy prefix of a work run: roots and approval floor. */
export function workSystemPolicy(workspace: WorkspaceContext | undefined): string {
  if (workspace === undefined) return 'Work mode: no workspace context.';
  return [
    `Workspace root: ${workspace.root}`,
    `Working directory: ${workspace.cwd}`,
    'Relative file paths and shell commands start at the working directory.',
    `Allowed roots: ${workspace.allowedRoots.join(', ')}`,
    'Approval rules: readFile, listDir, searchFiles and clipboardRead are read-only and need no approval.',
    'writeFile, applyPatch, deletePath, movePath and shell always need a per-action approval.',
    'launchApp, osClick and osKey also need approval. Paths outside the allowed roots are refused;',
    'destructive shell patterns are refused.',
    'You may create and edit files and run commands inside the workspace.',
  ].join('\n');
}

function isHostAction(action: AgentAction): action is HostAction {
  return (HOST_ACTION_KINDS as readonly string[]).includes(action.kind);
}

const SENSITIVE_EFFECT_KINDS: Readonly<Record<string, true>> = {
  clipboardRead: true,
  screenshot: true,
};

const FOREGROUND_EFFECT_KINDS: Readonly<Record<string, true>> = {
  tap: true,
  key: true,
  hold: true,
  move: true,
  wheel: true,
  drag: true,
  chord: true,
  osClick: true,
  osKey: true,
};

/** Concrete resource bound into an exact effect (never a model claim). */
export function effectResourceOf(action: AgentAction): string {
  switch (action.kind) {
    case 'launchApp':
      return action.executable;
    case 'shell':
      return action.command;
    case 'readFile':
    case 'writeFile':
    case 'applyPatch':
    case 'deletePath':
    case 'makeDir':
    case 'searchFiles':
    case 'listDir':
      return action.path;
    case 'movePath':
      return action.from;
    case 'clipboardRead':
    case 'clipboardWrite':
      return 'clipboard';
    case 'osClick':
      return `point:${action.x},${action.y}`;
    case 'osKey':
      return `keys:${action.keys.join('+')}`;
    case 'tap':
      return `anchor:${stableStringify(action.target)}`;
    case 'key':
    case 'chord':
      return `keys:${action.keys.join('+')}`;
    case 'hold':
      return `key:${action.key}`;
    case 'drag':
      return `drag:${stableStringify(action.from)}->${stableStringify(action.to)}`;
    case 'move':
      return `move:${action.dx},${action.dy}`;
    case 'wheel':
      return `wheel:${action.dx ?? 0},${action.dy ?? 0}`;
    case 'screenshot':
      return 'screen';
    case 'acquireWindow':
      return action.targetId === undefined
        ? `window:${action.launchIfMissing === true ? 'launch' : 'existing'}`
        : `window:${action.targetId}:${action.mode ?? 'write'}`;
    case 'discoverTargets':
      return `targets:${action.intent?.goal ?? action.goal ?? action.reason}`;
    case 'observe':
      return `lease:${action.leaseId}`;
    case 'switchWindow':
      return `lease:${action.leaseId}->target:${action.targetId}`;
    case 'releaseWindow':
      return `lease:${action.leaseId}`;
    case 'queryState':
      return 'state';
    case 'fetchEvidence':
      return 'evidence';
    case 'wait':
      return 'wait';
    case 'done':
      return 'done';
    case 'buildTool':
      return `tool:${action.spec.id}@${action.spec.version}`;
    case 'verifyTool':
    case 'runTool':
    case 'rollbackTool':
      return `tool:${action.id}@${action.version}`;
    case 'spawnAgent':
      return `worker:${action.role}:${action.goal.slice(0, 80)}`;
    case 'joinAgent':
    case 'cancelAgent':
      return `worker:${action.agentId}`;
    case 'invokePlugin':
      return action.toolId;
    default: {
      const exhaustive: never = action;
      return String(exhaustive);
    }
  }
}

export function effectTargetOf(action: AgentAction): string {
  switch (action.kind) {
    case 'movePath':
      return `${action.from} -> ${action.to}`;
    case 'launchApp':
      return action.cwd === undefined ? action.executable : `${action.executable} @ ${action.cwd}`;
    default:
      return effectResourceOf(action);
  }
}

/** One Trace audit record per host action (TRD §5.5). */
export function traceHostActionOf(
  action: HostAction,
  sideEffect: SideEffectLevel,
  authorizationRef: string | undefined,
  exitCode: number | undefined,
): TraceHostAction {
  const base = {
    kind: action.kind,
    sideEffect,
    ...(authorizationRef === undefined ? {} : { authorizationRef }),
  };
  switch (action.kind) {
    case 'shell':
      return {
        ...base,
        command: action.command,
        ...(exitCode === undefined ? {} : { exitCode }),
      };
    case 'launchApp':
      return { ...base, path: action.executable };
    case 'readFile':
    case 'writeFile':
    case 'applyPatch':
    case 'deletePath':
    case 'makeDir':
    case 'searchFiles':
    case 'listDir':
      return { ...base, path: action.path };
    case 'movePath':
      return { ...base, path: action.from, to: action.to };
    case 'osClick':
    case 'osKey':
    case 'clipboardRead':
    case 'clipboardWrite':
      return base;
    default:
      return base;
  }
}

function matchesOcr(label: string, target: Extract<TargetAnchor, { strategy: 'ocr' }>): boolean {
  switch (target.mode) {
    case 'contains':
      return label.includes(target.text);
    case 'equals':
      return label === target.text;
    case 'regex':
      try {
        return new RegExp(target.text).test(label);
      } catch {
        return false;
      }
  }
}

export function resolveTapPoint(
  target: TargetAnchor,
  anchors: readonly AnchorHit[],
): TapResolution {
  let base: RelPoint;
  switch (target.strategy) {
    case 'normalized':
      base = { x: target.x, y: target.y };
      break;
    case 'fixed':
      base = { x: target.x, y: target.y };
      break;
    case 'template': {
      const hit = anchors.find(
        (anchor) => anchor.strategy === 'template' && anchor.label === target.templateId,
      );
      if (hit === undefined) return { kind: 'missing' };
      base = hit.point;
      break;
    }
    case 'ocr': {
      const hit = anchors.find(
        (anchor) => anchor.strategy === 'ocr' && matchesOcr(anchor.label, target),
      );
      if (hit === undefined) return { kind: 'missing' };
      base = hit.point;
      break;
    }
  }
  const offset = 'offset' in target ? target.offset : undefined;
  const x = base.x + (offset?.dx ?? 0);
  const y = base.y + (offset?.dy ?? 0);
  if (x < 0 || x > 1 || y < 0 || y > 1) return { kind: 'out_of_bounds' };
  return { kind: 'point', point: { x, y } };
}

function toRecordedTarget(target: TargetAnchor): RecordedTarget {
  switch (target.strategy) {
    case 'normalized':
      return { strategy: 'normalized', x: target.x, y: target.y };
    case 'fixed':
      return { strategy: 'normalized', x: target.x, y: target.y };
    case 'template':
      return { strategy: 'template', templateId: target.templateId, region: target.region };
    case 'ocr':
      return { strategy: 'ocr', text: target.text, region: target.region };
  }
}

function toRecordedAction(action: AgentAction, rejected: boolean): RecordedAction {
  const base: RecordedAction = {
    kind: action.kind,
    sideEffect: action.sideEffect,
    reason: action.reason,
  };
  // A rejected action may carry coordinates the contract forbids; keep the kind
  // and the reason, drop the payload rather than writing invalid evidence.
  if (rejected) return base;
  switch (action.kind) {
    case 'tap':
      return { ...base, target: toRecordedTarget(action.target) };
    case 'drag':
      return { ...base, target: toRecordedTarget(action.from), keys: [] };
    case 'key':
    case 'chord':
      return { ...base, keys: action.keys };
    case 'hold':
      return { ...base, keys: [action.key] };
    case 'wait':
      return { ...base, until: action.until };
    // 通用执行层（TRD §5.13）：不写进游戏 Trace 的 target/keys，用 reason 承载摘要。
    // 完整命令与路径由 HostPort 侧的审计记录承担，那里有专用字段。
    case 'launchApp':
    case 'shell':
    case 'readFile':
    case 'writeFile':
    case 'applyPatch':
    case 'deletePath':
    case 'movePath':
    case 'makeDir':
    case 'searchFiles':
    case 'listDir':
    case 'osClick':
    case 'osKey':
    case 'clipboardRead':
    case 'clipboardWrite':
      return base;
    default:
      return base;
  }
}

function traceLedgerDiff(
  diffs: readonly LedgerDiff[],
): Record<string, { from: unknown; to: unknown }> | undefined {
  if (diffs.length === 0) return undefined;
  const record: Record<string, { from: unknown; to: unknown }> = {};
  for (const diff of diffs) record[diff.field] = { from: diff.before, to: diff.after };
  return record;
}

/** Returns a precise error for a structurally invalid action before Zod runs. */
function classifyInvalidAction(action: unknown): { code: ErrorCode; detail?: string } | undefined {
  if (action === null || typeof action !== 'object') return { code: ERROR.MODEL_PARSE_FAILED };
  const record = action as Record<string, unknown>;
  if (typeof record.kind !== 'string' || !(TOOL_NAMES as readonly string[]).includes(record.kind)) {
    return { code: ERROR.MODEL_TOOL_NOT_ALLOWED, detail: 'unknown_tool' };
  }
  if (record.kind === 'tap') {
    const target = record.target as Record<string, unknown> | undefined;
    if (target !== undefined && (target.strategy === 'normalized' || target.strategy === 'fixed')) {
      const { x, y } = target;
      if (typeof x === 'number' && typeof y === 'number' && (x < 0 || x > 1 || y < 0 || y > 1)) {
        return { code: ERROR.MODEL_ACTION_INVALID, detail: 'coordinate_out_of_bounds' };
      }
    }
  }
  return undefined;
}

export async function runLoop(
  deps: LoopDependencies,
  request: RunRequest,
  options: LoopRunOptions,
): Promise<LoopResult> {
  return withOtelSpan(
    'run',
    async () => {
      const clock = deps.ports.clock;
      const startedAt = nowIso(clock);
      const runId = options.runId ?? `run-${clock.now().toString(36)}-${++runSequence}`;
      try {
        const attemptLedger = await resolveRunLedger(deps, options, runId, startedAt);
        return await runLoopWithLedger(deps, request, options, runId, startedAt, attemptLedger);
      } finally {
        // Every exit path (success, failure, cancel, exception) releases this
        // owner's leases and bindings; the HUD/coordinator never keeps a ghost.
        if (deps.context !== undefined) {
          deps.context.releaseOwner(deps.context.owner);
        }
      }
    },
    (result) => result.terminal === 'Done',
  );
}

async function runLoopWithLedger(
  deps: LoopDependencies,
  request: RunRequest,
  options: LoopRunOptions,
  runId: string,
  startedAt: string,
  attemptLedger: LoopAttemptLedger,
): Promise<LoopResult> {
  const { ports, device, model, observer } = deps;
  const runContext = deps.context;
  const { signal } = options;
  const clock = ports.clock;
  const timestamp = (): string => nowIso(clock);
  const modelTimeoutMs = options.modelTimeoutMs ?? 30_000;
  const assertionTimeoutMs = options.assertionTimeoutMs ?? 2_000;
  const settleMs = options.settleMs ?? 0;
  const stableFrameTimeoutMs = options.stableFrameTimeoutMs ?? 1_000;
  const maxDispatchRetries =
    options.strictReplay || options.chat ? 0 : (options.maxDispatchRetries ?? 1);
  const trajectoryLimit = Math.max(1, options.trajectoryLimit ?? 8);
  const summaryEverySteps = Math.max(1, options.summaryEverySteps ?? trajectoryLimit);
  const control = options.control;
  const drainWorkerCancels = async (): Promise<void> => {
    const ids = control?.takeWorkerCancels?.() ?? [];
    if (deps.workers === undefined) return;
    for (const agentId of ids) {
      await deps.workers.cancelAgent(agentId, 'user_cancel').catch(() => undefined);
    }
  };
  const resume = options.resume;
  const resumedFrom = resume?.checkpoint.traceSeq;
  const runAgentId = options.agentId ?? runContext?.owner.agentId ?? 'main';
  const protectedObservation = options.chat !== undefined || options.guiWork !== undefined;
  let crossPlaneLeaseId = options.guiWork?.readLeaseId;
  let crossPlaneObservation: CrossPlaneObservationRef | undefined;
  let crossPlaneAnchors: AnchorHit[] = [];
  let crossPlaneOcr: OcrHit[] = [];
  let crossPlaneLastDispatch: CrossPlaneDispatchOutcome | undefined;
  let crossPlaneDispatchedThisStep = false;
  let windowObservationId: string | undefined;
  let probe: ProbeOutcome | undefined;
  let pendingLedgerDiff: LedgerDiff[] = [];

  const usesCrossPlaneDispatch = (action: AgentAction): boolean =>
    deps.crossPlane?.dispatch !== undefined &&
    crossPlaneLeaseId !== undefined &&
    crossPlaneObservation !== undefined &&
    CROSS_PLANE_DISPATCH_KINDS[action.kind] === true;

  let budgetSnapshot: AttemptBudgetSnapshot = await attemptLedger.snapshot();
  const refreshBudget = async (): Promise<AttemptBudgetSnapshot> => {
    budgetSnapshot = await attemptLedger.snapshot();
    return budgetSnapshot;
  };
  const baseBudget = (snapshot: AttemptBudgetSnapshot = budgetSnapshot): BudgetSnapshot =>
    projectBudgetSnapshot(snapshot);
  const detector = new NoProgressDetector({
    ...(options.progressFields === undefined ? {} : { progressFields: options.progressFields }),
    ...(options.noProgressWindowSteps === undefined
      ? {}
      : { windowSteps: options.noProgressWindowSteps }),
  });

  let state: RunState = 'Idle';
  let stepId = '';
  let stepIndex = budgetSnapshot.stepsUsed;
  let modelCalls = resume?.checkpoint.workflowState.counters.modelCalls ?? 0;
  let checkpointSeq = (resume?.checkpoint.seq ?? -1) + 1;
  let ledger: StateLedger =
    resume === undefined
      ? emptyLedger()
      : {
          schemaVersion: 1,
          entries: structuredClone(resume.checkpoint.ledger.entries),
          pendingSideEffects: structuredClone(resume.checkpoint.ledger.pendingSideEffects),
        };
  /** Set only until the first new trace step carries the segment boundary. */
  let pendingResumeMarker = resumedFrom;
  let envDigest = '';
  const isWork = request.mode === 'work';
  let envFingerprint: EnvFingerprint | undefined;
  let workspace: WorkspaceContext | undefined;
  let lastGoalPassed = false;
  let lastVerify: VerifyResult | undefined;
  let forcedStrategy = false;
  let verifyAttempt = 0;
  let fatalError: { code: ErrorCode; message: string } | undefined;
  /** 当前步骤的输入状态，控制器据此判定取消边界（TRD §4.3）。 */
  let inputSent = false;
  let waiting = false;
  let currentSideEffect: SideEffectLevel = 'readOnly';
  /** 当前步骤的中断信号：cancelStep 只中断等待/验证，不终止整个运行。 */
  let stepAbort: AbortController | undefined;
  const stepSignal = (): AbortSignal =>
    stepAbort === undefined ? signal : AbortSignal.any([signal, stepAbort.signal]);
  const stepAborted = (): boolean => stepAbort?.signal.aborted === true && !signal.aborted;
  const stepCounts: RunStepCounts = {
    total: 0,
    succeeded: 0,
    failed: 0,
    interrupted: 0,
    skipped: 0,
  };
  const history: ObservationRecord[] = [];
  const trajectorySteps: TrajectoryStep[] = options.chat?.previous?.steps ?? [];
  let possibleEffects = options.chat?.previous?.externalEffects ?? false;
  let observedFrame: FrameRef | undefined;
  /** Stage summaries of steps older than the recent window (max two). */
  let trajectorySummaries: string[] = options.chat?.previous?.summaries ?? [];
  /** How many committed steps are already covered by `trajectorySummaries`. */
  let summarizedThrough = 0;

  control?.bind(
    {
      inputSent: () => inputSent,
      waiting: () => waiting,
      sideEffect: () => currentSideEffect,
    },
    () => stepAbort?.abort(),
  );

  const emit = (event: RunEvent): void => {
    ports.events.emit(event);
  };

  const publishProgress = (): void => {
    if (envFingerprint === undefined && workspace === undefined) return;
    const progress: RunProgress = {
      schemaVersion: 2,
      runId,
      sessionId: request.sessionId,
      mode: request.mode,
      ...(request.workflowRef === undefined ? {} : { workflowRef: request.workflowRef }),
      ...(request.gameProfileRef === undefined ? {} : { gameProfileRef: request.gameProfileRef }),
      startedAt,
      state,
      stepId,
      modelCalls,
      steps: { ...stepCounts },
      budget: baseBudget(),
      ...(envFingerprint === undefined ? {} : { envFingerprint }),
      ...(workspace === undefined ? {} : { workspace }),
      pendingSideEffects: [...ledger.pendingSideEffects],
    };
    control?.publish(progress);
    options.onProgress?.(progress);
  };

  const base = (): { runId: string; stepId: string; state: RunState; timestamp: string } => ({
    runId,
    stepId,
    state,
    timestamp: timestamp(),
  });

  // Read through a call: TypeScript keeps the narrowed literal type of a `let`
  // that is only reassigned inside `move()`, which would make the phase checks
  // below look unreachable.
  const currentState = (): RunState => state;

  const move = (trigger: RunTrigger, context?: TransitionContext, reason?: string): RunState => {
    const from = state;
    const to = nextState(from, trigger, context);
    state = to;
    emit({
      ...base(),
      type: 'run.state',
      from,
      to,
      reason: reason ?? transitionReason(from, trigger),
    });
    return to;
  };

  const finish = (terminal: TerminalState, reason?: string, errorCode?: ErrorCode): LoopResult => {
    if (runContext !== undefined) {
      runContext.releaseOwner(runContext.owner);
      void runContext.coordinator?.releaseOwner?.(runContext.owner).catch(() => 0);
    }
    if (deps.planMode !== undefined) {
      const activePlan = deps.planMode.activePlan;
      if (
        activePlan !== undefined &&
        (activePlan.status === 'accepted' || activePlan.status === 'executing')
      ) {
        void (async () => {
          try {
            if (terminal === 'Done') {
              if (activePlan.status === 'accepted') {
                await deps.planMode!.transition(
                  activePlan.id,
                  activePlan.rev,
                  activePlan.hash,
                  'start',
                );
              }
              const executing = deps.planMode!.get(activePlan.id);
              if (executing?.status === 'executing') {
                await deps.planMode!.transition(
                  executing.id,
                  executing.rev,
                  executing.hash,
                  'complete',
                );
              }
            } else {
              await deps.planMode!.transition(
                activePlan.id,
                activePlan.rev,
                activePlan.hash,
                'cancel',
              );
            }
          } catch {
            // Plan bookkeeping must never replace the run's own terminal result.
          }
        })();
      }
    }
    publishProgress();
    emit({
      ...base(),
      type: 'run.ended',
      terminal,
      ...(reason === undefined ? {} : { reason }),
      ...(errorCode === undefined ? {} : { errorCode }),
    });
    return {
      runId,
      terminal,
      ...(reason === undefined ? {} : { reason }),
      ...(errorCode === undefined ? {} : { errorCode }),
      modelCalls,
      steps: stepIndex,
      budget: baseBudget(),
      ledger,
      pendingSideEffects: ledger.pendingSideEffects,
      ...(resumedFrom === undefined ? {} : { resumedFrom }),
    };
  };

  const abortNow = (): LoopResult => {
    if (!isTerminalState(state)) move('cancel');
    return finish('Aborted', 'cancelled');
  };

  const evaluate = async (
    assertions: readonly Assertion[],
    frame: Frame,
    evalSignal: AbortSignal = signal,
  ): Promise<{ passed: boolean; results: AssertionResult[] }> => {
    const evaluation = await raceAbort(
      ports.assertions.evaluate({
        assertions: [...assertions],
        frame,
        timeoutMs: assertionTimeoutMs,
        signal: evalSignal,
      }),
      evalSignal,
    );
    return { passed: evaluation.passed, results: evaluation.results };
  };

  const writeCheckpoint = async (
    workflowStepId: string,
    attempt: number,
    traceSeq: number,
  ): Promise<void> => {
    const budget = baseBudget(await refreshBudget());
    const checkpoint: RunCheckpoint = {
      runId,
      seq: checkpointSeq,
      mode: request.mode,
      schemaVersion: 1,
      ...(request.workflowRef === undefined ? {} : { workflowRef: request.workflowRef }),
      workflowState: {
        stepId: workflowStepId,
        attempt,
        counters: { rounds: stepIndex, modelCalls },
      },
      ledger,
      ledgerHash: ledgerDigest(ledger),
      pendingSideEffects: ledger.pendingSideEffects,
      budget,
      envFingerprint: envDigest,
      traceSeq,
      createdAt: timestamp(),
    };
    if (options.chat) checkpoint.continuity = await options.chat.continuity(checkpoint);
    await raceAbort(ports.checkpoints.write(checkpoint), signal);
    emit({
      ...base(),
      type: 'checkpoint.written',
      seq: checkpointSeq,
      ledgerHash: sha256(stableStringify(ledger)),
      budget,
    });
    checkpointSeq += 1;
  };

  /**
   * 安全点暂停（TRD §4.3）：写 checkpoint，等 resume，暂停时长不计入运行时长。
   * 返回 `'cancelled'` 表示暂停期间整个运行被取消，调用方应结束运行。
   */
  const pauseIfRequested = async (resumeState: RunState): Promise<'resumed' | 'cancelled'> => {
    if (control === undefined || !control.pauseRequested()) return 'resumed';
    await attemptLedger.pause();
    await refreshBudget();
    move('pause');
    try {
      await writeCheckpoint(stepId === '' ? 'run-start' : stepId, verifyAttempt, ports.trace.seq);
      publishProgress();
      await control.whenResumed(signal);
    } catch (error) {
      if (isAbort(error, signal)) return 'cancelled';
      throw error;
    } finally {
      await attemptLedger.resume();
      await refreshBudget();
    }
    move('resume', { resumeState }, 'resumed from pause');
    publishProgress();
    return 'resumed';
  };

  const attemptFields = (
    source: { attemptId?: string; providerRequestId?: string | null } | undefined,
  ): { attemptId?: string; providerRequestId?: string | null } => ({
    ...(source?.attemptId === undefined ? {} : { attemptId: source.attemptId }),
    ...(source?.providerRequestId === undefined
      ? {}
      : { providerRequestId: source.providerRequestId }),
  });

  const attemptEvidenceOf = async (
    requestId: string,
  ): Promise<{ attemptId?: string; providerRequestId?: string | null }> => {
    try {
      const match = (await attemptLedger.listAttempts())
        .filter((attempt) => attempt.ref.requestId === requestId)
        .at(-1);
      if (match === undefined) return {};
      return {
        attemptId: match.attemptId,
        ...(match.outcome?.providerRequestId === undefined
          ? {}
          : { providerRequestId: match.outcome.providerRequestId }),
      };
    } catch {
      return {};
    }
  };

  const callModel = async <T>(
    purpose: 'act' | 'summarize',
    requestId: string,
    invoke: (opts: CallOptions) => Promise<T>,
  ): Promise<T> => {
    if (signal.aborted) throw abortError();
    const controller = new AbortController();
    const callSignal = controller.signal;
    const pending = new Set<Promise<unknown>>();
    const openAttempts = new Map<string, number>();
    const track = async <R>(write: Promise<R>, committed: (value: R) => void): Promise<R> => {
      pending.add(write);
      try {
        const result = await write;
        committed(result);
        return result;
      } finally {
        pending.delete(write);
      }
    };
    const callOptions: CallOptions = {
      signal: callSignal,
      timeoutMs: modelTimeoutMs,
      parseRetries: purpose === 'act' ? 1 : 0,
      sessionId: request.sessionId,
      accounting: {
        ledger: {
          async reserve(ref, ceiling) {
            callSignal.throwIfAborted();
            const started = clock.now();
            const id = await track(attemptLedger.reserve(ref, ceiling), (id) => {
              openAttempts.set(id, started);
            });
            callSignal.throwIfAborted();
            return id;
          },
          async settle(id, outcome) {
            callSignal.throwIfAborted();
            return track(attemptLedger.settle(id, outcome), (snapshot) => {
              openAttempts.delete(id);
              budgetSnapshot = snapshot;
            });
          },
        },
        ref: {
          requestId,
          sessionId: request.sessionId,
          runId,
          agentId: runAgentId,
          ...(stepId === '' ? {} : { stepId }),
        },
        purpose,
        ceiling: (estimate) => ({
          maxInputTokens: Math.max(0, Math.ceil(estimate.inputTokens)),
          maxOutputTokens: Math.max(0, Math.ceil(model.profile.capabilities.maxOutputTokens)),
        }),
        usageRelation: 'exclusive',
        costSource: 'pricing',
      },
    };
    const { promise: interrupted, reject } = Promise.withResolvers<never>();
    const interrupt = (error: Error): void => {
      if (callSignal.aborted) return;
      reject(error);
      // Cancel transport and retry waits; the separate race also handles uncooperative ports.
      controller.abort(error);
    };
    const onAbort = (): void => interrupt(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    // Keep the timer referenced even when a port hangs without any active I/O.
    const timer = setTimeout(() => {
      const label = purpose === 'act' ? 'call' : 'summary';
      interrupt(
        new CapyAgentError(ERROR.MODEL_TIMEOUT, `model ${label} exceeded ${modelTimeoutMs}ms`, {
          retryable: true,
        }),
      );
    }, modelTimeoutMs);
    try {
      return await Promise.race([interrupted, (async () => invoke(callOptions))()]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (callSignal.aborted) {
        const stoppedAt = clock.now();
        // Wait only for accounting writes already started, never for the model port.
        await Promise.allSettled(pending);
        const status = codeOf(callSignal.reason) === ERROR.MODEL_TIMEOUT ? 'timeout' : 'aborted';
        for (const [id, started] of openAttempts) {
          budgetSnapshot = await attemptLedger.settle(id, {
            purpose,
            modelVersion: model.profile.modelId,
            providerRequestId: null,
            status,
            usage: null,
            cost: null,
            durationMs: Math.max(0, Math.round(stoppedAt - started)),
          });
        }
        openAttempts.clear();
      }
    }
  };

  const traceModelCall = async (
    callId: string,
    usage: Usage,
    purpose: 'act' | 'summarize',
    extras: {
      cache?: CacheObservation;
      estimate?: TokenEstimate;
      attemptId?: string;
      providerRequestId?: string | null;
    } = {},
  ): Promise<void> => {
    await raceAbort(
      ports.trace.appendModelCall({
        callId,
        ...(extras.attemptId === undefined ? {} : { attemptId: extras.attemptId }),
        ...(extras.providerRequestId === undefined
          ? {}
          : { providerRequestId: extras.providerRequestId }),
        purpose,
        usage: {
          // Trace's record cannot express "unknown"; 0 is the only representable
          // value, and the event's usage keeps the nulls.
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          ...(usage.cacheReadTokens === undefined || usage.cacheReadTokens === null
            ? {}
            : { cacheReadTokens: usage.cacheReadTokens }),
          ...(usage.cacheWriteTokens === undefined || usage.cacheWriteTokens === null
            ? {}
            : { cacheWriteTokens: usage.cacheWriteTokens }),
        },
        ...(extras.estimate === undefined
          ? {}
          : { estimatedInputTokens: extras.estimate.inputTokens }),
        ...(extras.cache === undefined ? {} : { cache: extras.cache }),
        ...(usage.costUsd === null ? {} : { cost: usage.costUsd }),
        at: timestamp(),
      }),
      signal,
    );
  };

  /**
   * Stage compression (Issue #47, TRD §4.9): once `summaryEverySteps` steps have
   * fallen out of the recent window, ask the model for one stage summary. A
   * failure or an empty result never fabricates text; those steps are simply
   * dropped by the deterministic window, as before.
   */
  const summarizeTrajectory = async (): Promise<'ok' | 'aborted'> => {
    const recentStart = Math.max(0, trajectorySteps.length - trajectoryLimit);
    if (recentStart - summarizedThrough < summaryEverySteps) return 'ok';
    const steps = trajectorySteps.slice(summarizedThrough, recentStart);
    summarizedThrough = recentStart;
    if (steps.length === 0) return 'ok';

    const callStarted = clock.now();
    const callId = `summary-${stepId}-${summarizedThrough}`;
    let outcome: 'ok' | 'timeout' | 'request_failed' | 'capability_unsupported' | 'aborted' =
      'request_failed';
    try {
      const output = await withOtelSpan(
        'summarize',
        () =>
          callModel('summarize', callId, (opts) =>
            model.summarize(
              {
                steps,
                previousSummaries: trajectorySummaries,
                maxTokens: MAX_STAGE_SUMMARY_TOKENS,
              },
              opts,
            ),
          ),
        (result) => !result.degraded && /\S/u.test(result.text),
      );
      await refreshBudget();
      if (!output.degraded) {
        const text = truncateText(output.text.trim(), MAX_STAGE_SUMMARY_TOKENS);
        if (text.length > 0) {
          trajectorySummaries = [...trajectorySummaries, text].slice(-MAX_STAGE_SUMMARIES);
          outcome = 'ok';
        }
      }
      const evidence = attemptFields(output);
      try {
        await traceModelCall(output.callId, output.usage, 'summarize', {
          ...(output.cache === undefined ? {} : { cache: output.cache }),
          ...(output.estimate === undefined ? {} : { estimate: output.estimate }),
          ...evidence,
        });
      } catch (error) {
        // A summary is an optimization; a trace write failure here must not
        // discard the decision round. The act call below keeps its strict path.
        if (isAbort(error, signal)) return 'aborted';
      }
      emit({
        ...base(),
        type: 'model.called',
        purpose: 'summarize',
        callId: output.callId,
        latencyMs: Math.max(0, clock.now() - callStarted),
        usage: output.usage,
        outcome,
        ...(output.cache === undefined ? {} : { cache: output.cache }),
        ...(output.estimate === undefined ? {} : { estimate: output.estimate }),
        ...evidence,
      });
    } catch (error) {
      if (isAbort(error, signal)) return 'aborted';
      outcome = 'request_failed';
      const failure = error instanceof CapyAgentError ? error : undefined;
      if (failure?.code === ERROR.MODEL_TIMEOUT) outcome = 'timeout';
      else if (failure?.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED) {
        outcome = 'capability_unsupported';
      }
      const evidence = await attemptEvidenceOf(callId);
      emit({
        ...base(),
        type: 'model.called',
        purpose: 'summarize',
        callId,
        latencyMs: Math.max(0, clock.now() - callStarted),
        usage: emptyUsage(),
        outcome,
        ...evidence,
      });
    }
    return 'ok';
  };

  const inputOptions = (probe: ProbeOutcome): InputOptions => ({
    mode: probe.inputMode,
    signal,
    ...(request.foregroundConsent === undefined
      ? {}
      : { foregroundConsent: request.foregroundConsent }),
  });

  // 通用执行层没有帧可看：完整结果落 artifact，模型只拿到尾部保留的摘要，
  // 摘要同时作为 TrajectoryStep.brief 的一行。读取按 path+mtime+size 命中缓存。
  let resolvedDrag: { from: RelPoint; to: RelPoint } | undefined;
  let consumeForegroundGrant: (() => void) | undefined;
  const settleHost = <T>(operation: Promise<T>, callSignal: AbortSignal) =>
    options.chat ? operation : raceAbort(operation, callSignal);
  const fileSignal = options.chat ? { signal } : {};
  let lastHostSummary: string | undefined;
  let lastToolResult: ToolResult | undefined = options.chat?.previous?.toolResult;
  let lastHostExitCode: number | undefined;
  /** Authorization that let the current step run, for the Trace audit record. */
  let authorizationRef: string | undefined;
  /**
   * Refusals per exact action digest (Issue #88). The map is run-scoped: a
   * different digest never consumes another action's budget, and an approval
   * clears its own entry.
   */
  const authorizationDenials = new Map<string, number>();
  /** Model-facing refusal text of the current round; also written to the Trace. */
  let denialSummary: string | undefined;
  /** The current refusal reached the limit: commit the step, then stop the run. */
  let denialEscalated = false;
  const readCache = new Map<string, { result: FileReadResult; tool: ToolResult }>();

  type HostOutcome = {
    ok: boolean;
    summary: string;
    truncated?: boolean;
    /** Text (readFile/clipboard) or a JSON-serializable payload written to the artifact. */
    full?: string | Record<string, unknown>;
    artifact?: ToolResult['artifact'];
    errorCode?: ErrorCode;
    cached?: boolean;
    cacheStepId?: string;
  };

  const publishToolResult = async (
    action: AgentAction,
    outcome: HostOutcome,
  ): Promise<ToolResult> => {
    let artifact = outcome.artifact;
    const summary = options.chat
      ? sanitizeSummaryText(outcome.summary).text || '[redacted]'
      : outcome.summary;
    if (artifact === undefined && deps.artifacts !== undefined && outcome.full !== undefined) {
      const content =
        typeof outcome.full === 'string' ? outcome.full : JSON.stringify(outcome.full, null, 2);
      if (content.length > 0) {
        artifact = await deps.artifacts.put({
          runId,
          stepId,
          name: `${action.kind}.${typeof outcome.full === 'string' ? 'txt' : 'json'}`,
          content,
        });
      }
    }
    lastToolResult = {
      stepId,
      actionKind: action.kind,
      ok: outcome.ok,
      summary,
      truncated: outcome.truncated ?? false,
      ...(artifact === undefined ? {} : { artifact }),
      ...(outcome.cached === true ? { cached: true } : {}),
      ...(outcome.cacheStepId === undefined ? {} : { cacheStepId: outcome.cacheStepId }),
      ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
    };
    lastHostSummary = briefOf(summary);
    return lastToolResult;
  };

  const cacheKeyOf = (action: Extract<AgentAction, { kind: 'readFile' }>): string =>
    JSON.stringify([
      action.path,
      action.offset ?? null,
      action.limit ?? null,
      action.maxBytes ?? null,
    ]);

  const dispatchHost = async (
    action: AgentAction,
  ): Promise<{ ok: true } | { ok: false; code: ErrorCode }> => {
    const host = deps.host;
    if (host === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'host port is not wired');
    }
    try {
      switch (action.kind) {
        case 'launchApp': {
          const result = await settleHost(
            host.launch({
              executable: action.executable,
              ...(options.chat ? { signal } : {}),
              ...(action.args === undefined ? {} : { args: action.args }),
              ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
            }),
            signal,
          );
          await publishToolResult(action, {
            ok: true,
            summary: `launched ${result.executable} pid=${result.pid ?? 'unknown'}`,
          });
          return { ok: true };
        }
        case 'shell': {
          const result = await settleHost(
            host.runShell({
              command: action.command,
              ...(options.chat ? { signal } : {}),
              ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
              ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
            }),
            signal,
          );
          readCache.clear();
          lastHostExitCode = result.exitCode ?? undefined;
          const shellFailed = result.timedOut || result.exitCode !== 0;
          if (shellFailed) markOtelToolSpanFailed();
          const formatted = formatShellResult(result);
          const failed = options.chat !== undefined && shellFailed;
          await publishToolResult(action, {
            ok: !failed,
            summary: formatted.text,
            truncated: formatted.truncated,
            full: { command: action.command, ...result },
            ...(failed ? { errorCode: ERROR.MODEL_REQUEST_FAILED } : {}),
          });
          return failed ? { ok: false, code: ERROR.MODEL_REQUEST_FAILED } : { ok: true };
        }
        case 'readFile': {
          const key = cacheKeyOf(action);
          const cached = readCache.get(key);
          if (cached !== undefined) {
            try {
              const stat = await raceAbort(host.statPath({ path: action.path }), signal);
              if (stat.mtimeMs === cached.result.mtimeMs && stat.size === cached.result.size) {
                const artifactAt = cached.tool.artifact?.readPath ?? cached.tool.artifact?.relPath;
                const summary = `cache hit: ${action.path} unchanged since ${cached.tool.stepId} (${stat.size}B, ${stat.mtimeMs}ms mtime); full result at ${artifactAt ?? 'the earlier step'}`;
                lastToolResult = {
                  stepId,
                  actionKind: action.kind,
                  ok: true,
                  summary,
                  truncated: cached.tool.truncated,
                  ...(cached.tool.artifact === undefined ? {} : { artifact: cached.tool.artifact }),
                  cached: true,
                  cacheStepId: cached.tool.stepId,
                };
                lastHostSummary = briefOf(summary);
                return { ok: true };
              }
            } catch (error) {
              if (isAbort(error, signal)) throw error;
            }
            readCache.delete(key);
          }
          const result = await raceAbort(
            host.readFile({
              path: action.path,
              ...(action.maxBytes === undefined ? {} : { maxBytes: action.maxBytes }),
              ...(action.offset === undefined ? {} : { offset: action.offset }),
              ...(action.limit === undefined ? {} : { limit: action.limit }),
            }),
            signal,
          );
          const formatted = formatReadResult(action.path, result);
          const tool = await publishToolResult(action, {
            ok: true,
            summary: formatted.text,
            truncated: formatted.truncated,
            full: result.content,
          });
          readCache.set(key, { result, tool });
          return { ok: true };
        }
        case 'writeFile': {
          await settleHost(
            host.writeFile({
              ...fileSignal,
              path: action.path,
              content: action.content,
              ...(action.encoding === undefined ? {} : { encoding: action.encoding }),
            }),
            signal,
          );
          readCache.clear();
          await publishToolResult(action, {
            ok: true,
            summary: `wrote ${action.path} (${Buffer.byteLength(action.content, 'utf8')}B)`,
          });
          return { ok: true };
        }
        case 'applyPatch': {
          const result = await settleHost(
            host.applyPatch({
              ...fileSignal,
              path: action.path,
              oldText: action.oldText,
              newText: action.newText,
              ...(action.replaceAll === undefined ? {} : { replaceAll: action.replaceAll }),
            }),
            signal,
          );
          readCache.clear();
          const formatted = formatPatchResult(result);
          await publishToolResult(action, {
            ok: true,
            summary: formatted.text,
            truncated: formatted.truncated,
            full: {
              ...result,
              oldTextBytes: action.oldText.length,
              newTextBytes: action.newText.length,
            },
          });
          return { ok: true };
        }
        case 'deletePath': {
          const result = await settleHost(
            host.deletePath({ path: action.path, ...fileSignal }),
            signal,
          );
          readCache.clear();
          const formatted = formatDeleteResult(result);
          await publishToolResult(action, {
            ok: true,
            summary: formatted.text,
            truncated: formatted.truncated,
          });
          return { ok: true };
        }
        case 'movePath': {
          const result = await settleHost(
            host.movePath({ from: action.from, to: action.to, ...fileSignal }),
            signal,
          );
          readCache.clear();
          const formatted = formatMoveResult(result);
          await publishToolResult(action, {
            ok: true,
            summary: formatted.text,
            truncated: formatted.truncated,
          });
          return { ok: true };
        }
        case 'makeDir': {
          const result = await settleHost(
            host.makeDir({ path: action.path, ...fileSignal }),
            signal,
          );
          readCache.clear();
          const formatted = formatMakeDirResult(result);
          await publishToolResult(action, {
            ok: true,
            summary: formatted.text,
            truncated: formatted.truncated,
          });
          return { ok: true };
        }
        case 'searchFiles': {
          const result = await raceAbort(
            host.searchFiles({
              path: action.path,
              ...(action.glob === undefined ? {} : { glob: action.glob }),
              ...(action.pattern === undefined ? {} : { pattern: action.pattern }),
              ...(action.maxResults === undefined ? {} : { maxResults: action.maxResults }),
            }),
            signal,
          );
          const formatted = formatSearchResult(result);
          await publishToolResult(action, {
            ok: true,
            summary: formatted.text,
            truncated: formatted.truncated,
            full: { query: action, ...result },
          });
          return { ok: true };
        }
        case 'listDir': {
          const result = await raceAbort(
            host.listDir({
              path: action.path,
              ...(action.maxEntries === undefined ? {} : { maxEntries: action.maxEntries }),
            }),
            signal,
          );
          const formatted = formatListDirResult(action.path, result);
          await publishToolResult(action, {
            ok: true,
            summary: formatted.text,
            truncated: formatted.truncated,
            full: { path: action.path, ...result },
          });
          return { ok: true };
        }
        case 'osClick': {
          await raceAbort(
            host.osClick({
              x: action.x,
              y: action.y,
              ...(action.button === undefined ? {} : { button: action.button }),
            }),
            signal,
          );
          await publishToolResult(action, {
            ok: true,
            summary: `clicked ${action.x},${action.y}`,
          });
          return { ok: true };
        }
        case 'osKey': {
          await raceAbort(host.osKey({ keys: action.keys }), signal);
          await publishToolResult(action, {
            ok: true,
            summary: `keys=${action.keys.join('+')}`,
          });
          return { ok: true };
        }
        case 'clipboardRead': {
          const text = await raceAbort(host.clipboardRead(), signal);
          await publishToolResult(action, {
            ok: true,
            summary: `clipboard ${text.length} chars:\n${text.slice(-2000)}`,
            truncated: text.length > 2000,
            ...(text.length === 0 ? {} : { full: text }),
          });
          return { ok: true };
        }
        case 'clipboardWrite': {
          await raceAbort(host.clipboardWrite({ text: action.text }), signal);
          await publishToolResult(action, {
            ok: true,
            summary: `clipboard written ${action.text.length} chars`,
          });
          return { ok: true };
        }
        default:
          return { ok: true };
      }
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      const code = codeOf(error) ?? ERROR.DEVICE_INPUT_UNAVAILABLE;
      const message = messageOf(error);
      await publishToolResult(action, {
        ok: false,
        summary: `${action.kind} failed (${code}): ${message}`,
        full: {
          error: {
            code,
            message,
            detail: error instanceof CapyAgentError ? error.detail : undefined,
          },
        },
        errorCode: code,
      });
      return { ok: false, code };
    }
  };

  const dispatchOnce = async (
    action: AgentAction,
    point: RelPoint | undefined,
    probe: ProbeOutcome,
  ): Promise<InputDispatchResult> => {
    switch (action.kind) {
      case 'tap': {
        if (point === undefined) {
          throw new CapyAgentError(ERROR.MODEL_ACTION_INVALID, 'tap has no resolved point', {
            detail: 'anchor_not_found',
          });
        }
        return raceAbort(
          device.click(point, {
            ...inputOptions(probe),
            ...(action.button ? { button: action.button } : {}),
            ...(action.count ? { count: action.count } : {}),
          }),
          signal,
        );
      }
      case 'key':
        return raceAbort(device.key(action.keys, inputOptions(probe)), signal);
      case 'chord': {
        if (device.chord === undefined) {
          throw new CapyAgentError(ERROR.MODEL_TOOL_NOT_ALLOWED, 'device does not support chord');
        }
        return raceAbort(device.chord(action.keys, inputOptions(probe)), signal);
      }
      case 'hold': {
        if (device.hold === undefined) {
          throw new CapyAgentError(ERROR.MODEL_TOOL_NOT_ALLOWED, 'device does not support hold');
        }
        return raceAbort(device.hold(action.key, action.durationMs, inputOptions(probe)), signal);
      }
      case 'move': {
        if (device.move === undefined) {
          throw new CapyAgentError(ERROR.MODEL_TOOL_NOT_ALLOWED, 'device does not support move');
        }
        return raceAbort(
          device.move({ dx: action.dx, dy: action.dy }, inputOptions(probe)),
          signal,
        );
      }
      case 'wheel': {
        if (action.at) {
          if (point === undefined || !device.wheelAt)
            throw new CapyAgentError(
              ERROR.MODEL_ACTION_INVALID,
              '滚轮定位失败或设备不支持定点滚轮',
            );
          return raceAbort(
            device.wheelAt(point, action.at.axis, action.at.steps, inputOptions(probe)),
            signal,
          );
        }
        if (device.wheel === undefined) {
          throw new CapyAgentError(ERROR.MODEL_TOOL_NOT_ALLOWED, 'device does not support wheel');
        }
        return raceAbort(
          device.wheel({ dx: action.dx ?? 0, dy: action.dy ?? 0 }, inputOptions(probe)),
          signal,
        );
      }
      case 'drag': {
        if (!resolvedDrag)
          throw new CapyAgentError(ERROR.MODEL_ACTION_INVALID, 'drag anchor is unavailable');
        return raceAbort(
          device.drag(resolvedDrag.from, resolvedDrag.to, {
            ...inputOptions(probe),
            ...(action.durationMs === undefined ? {} : { durationMs: action.durationMs }),
            ...(action.button === undefined ? {} : { button: action.button }),
          }),
          signal,
        );
      }
      case 'wait': {
        const timeoutMs = action.timeoutMs ?? 1_000;
        waiting = true;
        try {
          await raceAbort(device.wait(timeoutMs, stepSignal()), stepSignal());
        } finally {
          waiting = false;
        }
        return {
          mode: probe.inputMode,
          dispatched: false,
          outcome: 'sent',
          at: timestamp(),
          dispatchMs: timeoutMs,
        };
      }
      case 'screenshot': {
        const shot = await raceAbort(device.screenshot({ signal }), signal);
        await raceAbort(ports.frames.put(shot), signal);
        return {
          mode: probe.inputMode,
          dispatched: false,
          outcome: 'sent',
          at: timestamp(),
          dispatchMs: 0,
        };
      }
      default:
        return {
          mode: probe.inputMode,
          dispatched: false,
          outcome: 'sent',
          at: timestamp(),
          dispatchMs: 0,
        };
    }
  };

  /** Execute a server-validated cross-plane control action through composeRun. */
  const dispatchCrossPlaneAction = async (
    action: AgentAction,
  ): Promise<DispatchOutcome | undefined> => {
    const tools = deps.crossPlane;
    if (tools === undefined) return undefined;
    let raw: unknown;
    if (action.kind === 'discoverTargets') {
      const intent = action.intent ?? {
        goal: action.goal ?? action.reason,
        ...(action.appHint === undefined ? {} : { appHint: action.appHint }),
        ...(action.accountAlias === undefined ? {} : { accountAlias: action.accountAlias }),
        ...(action.workspaceId === undefined ? {} : { workspaceId: action.workspaceId }),
      };
      raw = { kind: 'discoverTargets', intent };
    } else if (action.kind === 'acquireWindow') {
      if (action.targetId === undefined || action.mode === undefined) return undefined;
      raw = { kind: 'acquireWindow', targetId: action.targetId, mode: action.mode };
    } else if (action.kind === 'observe') {
      raw = { kind: 'observe', leaseId: action.leaseId };
    } else if (action.kind === 'switchWindow') {
      raw = {
        kind: 'switchWindow',
        leaseId: action.leaseId,
        targetId: action.targetId,
        mode: action.mode ?? 'write',
      };
    } else if (action.kind === 'releaseWindow') {
      raw = { kind: 'releaseWindow', leaseId: action.leaseId };
    } else {
      return undefined;
    }
    const started = clock.now();
    try {
      if (protectedObservation && action.kind !== 'discoverTargets') {
        observedFrame = undefined;
        crossPlaneObservation = undefined;
      }
      const outcome = await raceAbort(tools.execute(raw, signal), signal);
      const elapsed = Math.max(0, clock.now() - started);
      switch (action.kind) {
        case 'discoverTargets': {
          const targets = outcome.targets ?? [];
          const labels = targets
            .map(
              (target) =>
                `${target.targetId}:${target.label ?? target.kind ?? 'target'}${
                  target.authorized === false ? ' (unauthorized)' : ''
                }`,
            )
            .join('; ');
          const summary = `status=${outcome.status ?? 'unknown'} targets=${targets.length}${
            outcome.selectedTargetId === undefined ? '' : ` selected=${outcome.selectedTargetId}`
          }${outcome.reason === undefined ? '' : ` reason=${outcome.reason}`}${
            labels.length === 0 ? '' : ` [${labels}]`
          }`;
          await publishToolResult(action, {
            ok: true,
            summary,
            full: outcome as unknown as Record<string, unknown>,
          });
          runContext?.recordObservation({
            kind: 'state',
            label: 'discoverTargets',
            summary,
            capturedAt: timestamp(),
            ttlMs: 30_000,
            data: { status: outcome.status, targetIds: targets.map((target) => target.targetId) },
          });
          return { kind: 'sent', dispatchMs: elapsed };
        }
        case 'acquireWindow': {
          const leaseId = outcome.leaseId ?? outcome.lease?.leaseId;
          if (leaseId === undefined) {
            const summary = outcome.summary ?? 'window acquisition returned no lease';
            await publishToolResult(action, {
              ok: false,
              summary,
              full: outcome as unknown as Record<string, unknown>,
              errorCode: ERROR.DEVICE_BINDING_MISMATCH,
            });
            return {
              kind: 'tool_failed',
              code: ERROR.DEVICE_BINDING_MISMATCH,
              dispatchMs: elapsed,
            };
          }
          crossPlaneLeaseId = leaseId;
          options.guiWork?.onLeaseChange(leaseId);
          crossPlaneObservation = outcome.observation;
          crossPlaneAnchors = [];
          crossPlaneOcr = [];
          windowObservationId = undefined;
          const summary = outcome.summary ?? `acquired lease ${leaseId}`;
          await publishToolResult(action, {
            ok: true,
            summary,
            full: outcome as unknown as Record<string, unknown>,
          });
          runContext?.recordObservation({
            kind: 'state',
            label: 'acquireWindow',
            summary,
            capturedAt: timestamp(),
            ttlMs: 30_000,
            data: { leaseId, launched: outcome.launched ?? false },
          });
          return { kind: 'sent', dispatchMs: elapsed };
        }
        case 'observe': {
          if (outcome.observation === undefined) {
            await publishToolResult(action, {
              ok: false,
              summary: outcome.summary ?? `observe returned no observation for ${action.leaseId}`,
              full: outcome as unknown as Record<string, unknown>,
              errorCode: ERROR.DEVICE_CAPTURE_FAILED,
            });
            return { kind: 'tool_failed', code: ERROR.DEVICE_CAPTURE_FAILED, dispatchMs: elapsed };
          }
          crossPlaneObservation = outcome.observation;
          if (protectedObservation) observedFrame = frameRefSchema.safeParse(outcome.frameRef).data;
          crossPlaneAnchors = [...(outcome.anchors ?? [])];
          crossPlaneOcr = [...(outcome.ocr ?? [])];
          const summary =
            outcome.summary ??
            `observed lease ${action.leaseId}: anchors=${crossPlaneAnchors.length}, ocr=${crossPlaneOcr.length}`;
          await publishToolResult(action, {
            ok: true,
            summary,
            full: outcome as unknown as Record<string, unknown>,
          });
          return { kind: 'sent', dispatchMs: elapsed };
        }
        case 'switchWindow': {
          const leaseId = outcome.leaseId ?? outcome.lease?.leaseId ?? action.leaseId;
          crossPlaneLeaseId = leaseId;
          options.guiWork?.onLeaseChange(leaseId);
          crossPlaneObservation = outcome.observation;
          crossPlaneAnchors = [];
          crossPlaneOcr = [];
          windowObservationId = undefined;
          const summary = outcome.summary ?? `switched to ${action.targetId} (lease ${leaseId})`;
          await publishToolResult(action, {
            ok: true,
            summary,
            full: outcome as unknown as Record<string, unknown>,
          });
          return { kind: 'sent', dispatchMs: elapsed };
        }
        case 'releaseWindow': {
          const released = outcome.released === true;
          if (released && crossPlaneLeaseId === action.leaseId) {
            crossPlaneLeaseId = undefined;
            options.guiWork?.onLeaseChange(undefined);
            crossPlaneObservation = undefined;
            crossPlaneAnchors = [];
            crossPlaneOcr = [];
          }
          const summary = `released lease ${action.leaseId}: ${released ? 'yes' : 'no'}`;
          await publishToolResult(action, {
            ok: released,
            summary,
            full: outcome as unknown as Record<string, unknown>,
            ...(released ? {} : { errorCode: ERROR.DEVICE_BINDING_MISMATCH }),
          });
          return released
            ? { kind: 'sent', dispatchMs: elapsed }
            : { kind: 'tool_failed', code: ERROR.DEVICE_BINDING_MISMATCH, dispatchMs: elapsed };
        }
      }
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      const code = codeOf(error) ?? ERROR.DEVICE_BINDING_MISMATCH;
      const message = messageOf(error);
      await publishToolResult(action, {
        ok: false,
        summary: `${action.kind} failed (${code}): ${message}`,
        errorCode: code,
      });
      return { kind: 'tool_failed', code, dispatchMs: Math.max(0, clock.now() - started) };
    }
  };

  const dispatchDelegatedAction = async (action: AgentAction): Promise<DispatchOutcome> => {
    const started = clock.now();
    const elapsed = (): number => Math.max(0, clock.now() - started);
    try {
      if (action.kind === 'buildTool') {
        const result = await raceAbort(deps.workTools!.buildTool(action.spec, signal), signal);
        const record =
          typeof result === 'object' && result !== null
            ? (result as Record<string, unknown>)
            : undefined;
        const text = JSON.stringify(result) ?? String(result);
        await publishToolResult(action, {
          ok: true,
          summary: truncateText(text, 4_000),
          full: record ?? { value: result },
        });
        return { kind: 'sent', dispatchMs: elapsed() };
      }
      if (
        action.kind === 'verifyTool' ||
        action.kind === 'runTool' ||
        action.kind === 'rollbackTool'
      ) {
        const result =
          action.kind === 'verifyTool'
            ? await raceAbort(deps.workTools!.verifyTool(action.id, action.version, signal), signal)
            : action.kind === 'runTool'
              ? await raceAbort(
                  deps.workTools!.runTool(action.id, action.version, action.args, signal),
                  signal,
                )
              : await raceAbort(
                  deps.workTools!.rollbackTool(action.id, action.version, signal),
                  signal,
                );
        const record =
          typeof result === 'object' && result !== null
            ? (result as Record<string, unknown>)
            : undefined;
        const ok =
          record === undefined
            ? true
            : record.ok !== false && record.cancelled !== true && record.timedOut !== true;
        const text = JSON.stringify(result) ?? String(result);
        await publishToolResult(action, {
          ok,
          summary: truncateText(text, 4_000),
          full: record ?? { value: result },
          ...(ok ? {} : { errorCode: ERROR.MODEL_REQUEST_FAILED }),
        });
        return ok
          ? { kind: 'sent', dispatchMs: elapsed() }
          : { kind: 'tool_failed', code: ERROR.MODEL_REQUEST_FAILED, dispatchMs: elapsed() };
      }
      if (action.kind === 'spawnAgent') {
        const ref = await raceAbort(
          deps.workers!.spawnAgent({
            goal: action.goal,
            scope: action.scope,
            role: action.role,
          }),
          signal,
        );
        await publishToolResult(action, {
          ok: true,
          summary: `spawned ${ref.agentId} (${ref.role}) status=${ref.status}`,
          full: ref as unknown as Record<string, unknown>,
        });
        return { kind: 'sent', dispatchMs: elapsed() };
      }
      if (action.kind === 'joinAgent') {
        const pendingJoin = deps.workers!.joinAgent(action.agentId);
        let result: WorkerResult;
        for (;;) {
          const cancelWait = control?.whenWorkerCancel?.(signal);
          if (cancelWait === undefined) {
            result = await raceAbort(pendingJoin, signal);
            break;
          }
          const outcome = await raceAbort(
            Promise.race([
              pendingJoin.then((joined) => ({ kind: 'joined' as const, result: joined })),
              cancelWait.then(() => ({ kind: 'cancel' as const })),
            ]),
            signal,
          );
          if (outcome.kind === 'joined') {
            result = outcome.result;
            break;
          }
          const cancelledIds = control?.takeWorkerCancels?.() ?? [];
          for (const agentId of cancelledIds) {
            await raceAbort(deps.workers!.cancelAgent(agentId, 'user_cancel'), signal).catch(
              () => undefined,
            );
          }
          if (cancelledIds.includes(action.agentId)) {
            result = await raceAbort(pendingJoin, signal);
            break;
          }
        }
        const ok = result.status === 'completed';
        await publishToolResult(action, {
          ok,
          summary: `${result.agentId} ${result.status}: ${result.summary}`,
          full: result as unknown as Record<string, unknown>,
          ...(ok ? {} : { errorCode: ERROR.MODEL_REQUEST_FAILED }),
        });
        return ok
          ? { kind: 'sent', dispatchMs: elapsed() }
          : { kind: 'tool_failed', code: ERROR.MODEL_REQUEST_FAILED, dispatchMs: elapsed() };
      }
      if (action.kind === 'cancelAgent') {
        await raceAbort(deps.workers!.cancelAgent(action.agentId), signal);
        await publishToolResult(action, {
          ok: true,
          summary: `cancelled ${action.agentId}`,
        });
        return { kind: 'sent', dispatchMs: elapsed() };
      }
      if (action.kind === 'invokePlugin') {
        const result = await raceAbort(
          deps.pluginHost!.invokePlugin(action.toolId, action.args, signal),
          signal,
        );
        const ok = result.ok === true;
        const denied =
          result.errorCode !== undefined &&
          /denied|authorization|disabled|plan/i.test(result.errorCode);
        const errorCode = ok
          ? undefined
          : denied
            ? ERROR.AUTHORIZATION_REQUIRED
            : ERROR.MODEL_REQUEST_FAILED;
        await publishToolResult(action, {
          ok,
          summary: result.summary,
          truncated: result.truncated === true,
          full: result as unknown as Record<string, unknown>,
          ...(result.artifact === undefined ? {} : { artifact: result.artifact }),
          ...(errorCode === undefined ? {} : { errorCode }),
        });
        if (options.chat && !ok && result.dispatched && result.errorDetail !== 'plugin_tool_error')
          return { kind: 'unknown', dispatchMs: elapsed() };
        return ok
          ? { kind: 'sent', dispatchMs: elapsed() }
          : {
              kind: 'tool_failed',
              code: errorCode!,
              dispatchMs: elapsed(),
              ...(result.dispatched === false ? { notSent: true } : {}),
            };
      }
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      if (action.kind === 'spawnAgent') throw error;
      const code = codeOf(error) ?? ERROR.MODEL_REQUEST_FAILED;
      await publishToolResult(action, {
        ok: false,
        summary: `${action.kind} failed (${code}): ${messageOf(error)}`,
        errorCode: code,
      });
      return { kind: 'tool_failed', code, dispatchMs: elapsed() };
    }
    return { kind: 'tool_failed', code: ERROR.MODEL_TOOL_NOT_ALLOWED, dispatchMs: elapsed() };
  };

  const dispatchAction = async (
    action: AgentAction,
    point: RelPoint | undefined,
    activeProbe: ProbeOutcome | undefined,
  ): Promise<DispatchOutcome> => {
    const crossPlaneOutcome = await dispatchCrossPlaneAction(action);
    if (crossPlaneOutcome !== undefined) return crossPlaneOutcome;
    if (DELEGATED_TOOL_KINDS[action.kind] === true) {
      return dispatchDelegatedAction(action);
    }
    if (action.kind === 'acquireWindow') {
      if (deps.attachWindow === undefined) {
        return {
          kind: 'tool_failed',
          code: ERROR.MODEL_TOOL_NOT_ALLOWED,
          dispatchMs: 0,
        };
      }
      const started = clock.now();
      try {
        const attached = await raceAbort(
          deps.attachWindow.acquire({
            request: {
              runId,
              stepId,
              action,
              ...(authorizationRef === undefined ? {} : { authorizationRef }),
            },
            signal,
          }),
          signal,
        );
        activeProbe = attached.probe;
        probe = attached.probe;
        runContext?.attachBinding(attached.binding);
        runContext?.recordObservation({
          kind: 'state',
          label: `window:${attached.binding.hwndHex}`,
          summary: attached.summary,
          capturedAt: timestamp(),
          ttlMs: 60_000,
        });
        const lease = runContext?.acquireLease({
          leaseId: `${runId}:window`,
          mode: 'write',
          now: timestamp(),
        });
        if (lease !== undefined && !lease.ok) {
          return {
            kind: 'tool_failed',
            code: ERROR.DEVICE_BINDING_MISMATCH,
            dispatchMs: Math.max(0, clock.now() - started),
          };
        }
        await publishToolResult(action, { ok: true, summary: attached.summary });
        return { kind: 'sent', dispatchMs: Math.max(0, clock.now() - started) };
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        return {
          kind: 'tool_failed',
          code: codeOf(error) ?? ERROR.DEVICE_WINDOW_NOT_FOUND,
          dispatchMs: Math.max(0, clock.now() - started),
        };
      }
    }
    if (HOST_ACTION_FLOOR[action.kind] !== undefined) {
      const started = clock.now();
      const outcome = await dispatchHost(action);
      const dispatchMs = Math.max(0, clock.now() - started);
      if (lastToolResult !== undefined) {
        const kind =
          action.kind === 'shell'
            ? 'terminal'
            : action.kind === 'readFile' ||
                action.kind === 'searchFiles' ||
                action.kind === 'listDir'
              ? 'file'
              : 'state';
        runContext?.recordObservation({
          kind,
          label: action.kind,
          summary: lastToolResult.summary,
          capturedAt: timestamp(),
          ttlMs: 60_000,
          ...(lastToolResult.ok ? {} : { data: { errorCode: lastToolResult.errorCode ?? '' } }),
        });
      }
      return outcome.ok
        ? { kind: 'sent', dispatchMs }
        : { kind: 'tool_failed', code: outcome.code, dispatchMs };
    }
    if (usesCrossPlaneDispatch(action)) {
      const started = clock.now();
      let actionInput: CrossPlaneDispatchInput['action'];
      if (action.kind === 'tap') {
        if (point === undefined) {
          return { kind: 'tool_failed', code: ERROR.MODEL_ACTION_INVALID, dispatchMs: 0 };
        }
        actionInput = {
          kind: 'tap',
          point,
          ...(options.chat || action.button || action.count
            ? {
                options: {
                  mode: options.chat ? 'foreground' : 'post_message',
                  button: action.button,
                  count: action.count,
                },
              }
            : {}),
        };
      } else if (action.kind === 'key') {
        actionInput = { kind: 'key', keys: [...action.keys] };
      } else if (action.kind === 'drag') {
        if (!resolvedDrag) {
          return { kind: 'tool_failed', code: ERROR.MODEL_ACTION_INVALID, dispatchMs: 0 };
        }
        actionInput = {
          kind: 'drag',
          ...resolvedDrag,
          ...(options.chat || action.button || action.durationMs
            ? {
                options: {
                  mode: options.chat ? 'foreground' : 'post_message',
                  durationMs: action.durationMs,
                  button: action.button,
                },
              }
            : {}),
        };
      } else {
        return { kind: 'tool_failed', code: ERROR.MODEL_TOOL_NOT_ALLOWED, dispatchMs: 0 };
      }
      let result: CrossPlaneDispatchOutcome;
      try {
        result = await raceAbort(
          deps.crossPlane!.dispatch!({
            leaseId: crossPlaneLeaseId!,
            observation: crossPlaneObservation!,
            action: actionInput,
            actionDigest: sha256(stableStringify(action)),
            sideEffect: currentSideEffect,
            reason: action.reason,
            ...(action.expectedPost === undefined ? {} : { expectedPost: action.expectedPost }),
            stepId,
            signal,
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        if (stepAborted()) {
          return { kind: 'cancelled', dispatchMs: Math.max(0, clock.now() - started) };
        }
        const code = codeOf(error) ?? ERROR.DEVICE_INPUT_UNAVAILABLE;
        const message = messageOf(error);
        await publishToolResult(action, {
          ok: false,
          summary: `${action.kind} dispatch failed (${code}): ${message}`,
          errorCode: code,
        });
        return { kind: 'tool_failed', code, dispatchMs: Math.max(0, clock.now() - started) };
      } finally {
        // Either the input or a failed revalidation can invalidate the observed pixels.
        if (protectedObservation) {
          observedFrame = undefined;
          crossPlaneObservation = undefined;
        }
      }
      crossPlaneLastDispatch = result;
      crossPlaneDispatchedThisStep = true;
      const dispatchMs = Math.max(0, clock.now() - started);
      const hasPost = (action.expectedPost ?? []).length > 0;
      const ok = result.ok === true || (!options.chat && !hasPost && result.dispatched === true);
      const failureCode =
        result.classification === 'denied'
          ? ERROR.AUTHORIZATION_REQUIRED
          : result.classification === 'cancelled'
            ? ERROR.DEVICE_CANCELLED
            : hasPost
              ? ERROR.WORKFLOW_ASSERTION_FAILED
              : ERROR.DEVICE_BINDING_MISMATCH;
      const summary =
        result.reason ??
        `${action.kind} ${ok ? 'verified' : 'refused'} (${result.classification ?? 'unknown'})`;
      await publishToolResult(action, {
        ok,
        summary,
        full: result as unknown as Record<string, unknown>,
        ...(ok ? {} : { errorCode: failureCode }),
      });
      if (result.classification === 'unknown') return { kind: 'unknown', dispatchMs };
      if (!result.dispatched) {
        if (result.classification === 'cancelled') return { kind: 'cancelled', dispatchMs };
        return { kind: 'tool_failed', code: failureCode, dispatchMs, notSent: true };
      }
      return ok
        ? { kind: 'sent', dispatchMs }
        : { kind: 'tool_failed', code: failureCode, dispatchMs };
    }
    if (activeProbe === undefined) {
      // `done` ends a work run without any input; every other non-host action
      // is rejected by the work whitelist before dispatch.
      if (action.kind === 'done') return { kind: 'sent', dispatchMs: 0 };
      throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'window probe outcome is missing');
    }
    let attempts = 0;
    for (;;) {
      const started = clock.now();
      let result: InputDispatchResult;
      try {
        const foreground = options.foreground;
        result =
          foreground && INPUT_ACTION_KINDS[action.kind]
            ? await foreground(() => {
                consumeForegroundGrant?.();
                return dispatchOnce(action, point, activeProbe);
              })
            : await dispatchOnce(action, point, activeProbe);
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        if (stepAborted()) {
          return { kind: 'cancelled', dispatchMs: Math.max(0, clock.now() - started) };
        }
        return {
          kind: 'failed',
          code: codeOf(error) ?? ERROR.DEVICE_INPUT_UNAVAILABLE,
          dispatchMs: Math.max(0, clock.now() - started),
        };
      }
      const dispatchMs = Math.max(result.dispatchMs, clock.now() - started);
      if (result.outcome === 'sent') return { kind: 'sent', dispatchMs };
      if (result.outcome === 'unknown') return { kind: 'unknown', dispatchMs };
      if (attempts >= maxDispatchRetries) {
        return {
          kind: 'failed',
          code: result.errorCode ?? ERROR.DEVICE_INPUT_UNAVAILABLE,
          dispatchMs,
        };
      }
      attempts += 1;
      move('dispatch_retry');
    }
  };

  const buildEffect = async (
    action: AgentAction,
    effectiveSideEffect: SideEffectLevel,
    verificationOnly: boolean,
  ): Promise<Effect> => {
    const actionDigest = sha256(stableStringify(action));
    const nowMs = clock.now();
    const workspaceRoot =
      workspace?.root ??
      deps.hostPolicy?.allowedRoots?.[0] ??
      options.workspace?.root ??
      deps.hostPolicy?.cwd;
    const actionCwd =
      'cwd' in action && typeof action.cwd === 'string' && action.cwd.length > 0
        ? action.cwd
        : undefined;
    const cwdRealPath =
      actionCwd ?? deps.hostPolicy?.cwd ?? options.workspace?.cwd ?? workspace?.cwd;
    let exeRealPath: string | undefined;
    let exeHash: string | undefined;
    if (action.kind === 'launchApp') {
      exeRealPath = action.executable;
      if (deps.host?.executableIdentity !== undefined) {
        try {
          const identity = await raceAbort(
            deps.host.executableIdentity({ executable: action.executable }),
            signal,
          );
          exeRealPath = identity.realPath;
          exeHash = identity.sha256;
        } catch (error) {
          if (options.chat || isAbort(error, signal)) throw error;
        }
      }
    }
    const argv = action.kind === 'launchApp' ? [...(action.args ?? [])] : undefined;
    return effectSchema.parse({
      id: `eff-${runId}-${stepId}-${actionDigest.slice(0, 16)}`,
      runId,
      agentId: runContext?.owner.agentId ?? 'main',
      stepId,
      kind: action.kind,
      resource: effectResourceOf(action),
      normalizedArgsHash: actionDigest,
      scopeRev: ports.authorization.scopeRev ?? 0,
      risk: effectiveSideEffect,
      expiresAt: new Date(nowMs + MAX_APPROVAL_TTL_MS).toISOString(),
      ...(workspaceRoot === undefined ? {} : { workspace: workspaceRoot }),
      ...(exeRealPath === undefined ? {} : { exeRealPath }),
      ...(exeHash === undefined ? {} : { exeHash }),
      ...(argv === undefined ? {} : { argv }),
      ...(cwdRealPath === undefined ? {} : { cwdRealPath }),
      ...(envDigest.length === 0 ? {} : { envDigest }),
      toolVersion: CAPYAGENT_TOOL_VERSION,
      intent: action.reason,
      target: effectTargetOf(action),
      ...(options.strictReplay ? { preview: JSON.stringify({ action, resolvedDrag }) } : {}),
      ...(protectedObservation && action.kind === 'observe'
        ? {
            preview: verificationOnly
              ? `读取并保存当前窗口画面，仅在本地验证完成条件，租约 ${action.leaseId}`
              : `将当前窗口画面发送至本轮模型，租约 ${action.leaseId}`,
          }
        : options.chat
          ? { preview: options.chat.preview(action) }
          : {}),
      reversible: effectiveSideEffect === 'readOnly' || effectiveSideEffect === 'reversible',
      ...(SENSITIVE_EFFECT_KINDS[action.kind] === true ||
      (protectedObservation && action.kind === 'observe')
        ? { sensitive: true }
        : {}),
      ...(FOREGROUND_EFFECT_KINDS[action.kind] === true ? { requiresForeground: true } : {}),
    });
  };

  /**
   * Re-check the observation that authorized this step immediately before the
   * effect is consumed. A fresh frame with identical semantics refreshes only
   * the observation ref; changed semantics/effect refuse the dispatch so the
   * caller can burn the grant and replan.
   */
  const revalidateBeforeActing = async (
    action: AgentAction,
    actionDigest: string,
  ): Promise<{ ok: true } | { ok: false; status: string; reason: string }> => {
    if (runContext === undefined || windowObservationId === undefined) return { ok: true };
    const hostAction = HOST_ACTION_FLOOR[action.kind] !== undefined;
    if (
      hostAction ||
      DELEGATED_TOOL_KINDS[action.kind] === true ||
      action.kind === 'acquireWindow' ||
      CROSS_PLANE_CONTROL_KINDS[action.kind] === true ||
      action.kind === 'done' ||
      usesCrossPlaneDispatch(action)
    ) {
      return { ok: true };
    }
    let freshFrame: Frame;
    try {
      freshFrame = await raceAbort(device.screenshot({ signal }), signal);
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      return { ok: false, status: 'stale', reason: `could not refresh frame: ${messageOf(error)}` };
    }
    if (options.strictReplay && freshFrame.contentHash !== history.at(-1)?.frame.sha256)
      return { ok: false, status: 'stale', reason: '授权后窗口画面已变更' };
    let freshRead: ObservationRead;
    try {
      freshRead = await raceAbort(
        observer.read({ request, frame: freshFrame, ledger, signal }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      return {
        ok: false,
        status: 'stale',
        reason: `observation refresh failed: ${messageOf(error)}`,
      };
    }
    const binding = runContext.activeBinding();
    const windowKey = runContext.activeWindowKey();
    const data: Record<string, unknown> = {
      subject: binding?.title ?? binding?.processName ?? 'window',
      clientArea: { width: freshFrame.width, height: freshFrame.height },
      captureMode: freshFrame.mode,
      anchors: freshRead.anchors,
      ocr: freshRead.ocr,
    };
    const revalidation = runContext.revalidateObservation(windowObservationId, {
      now: timestamp(),
      owner: runContext.owner,
      scopeRev: runContext.scopeRev,
      evidenceHash: freshFrame.contentHash,
      data,
      semanticDigest: observationSemanticDigest(data),
      summary: `frame ${freshFrame.contentHash.slice(0, 12)} ${freshFrame.width}x${freshFrame.height}, anchors=${freshRead.anchors.length}, ocr=${freshRead.ocr.length}`,
      actionDigest,
      ...(windowKey === undefined ? {} : { generation: windowKey.generation }),
    });
    if (freshRead.ledgerDiff.length > 0) pendingLedgerDiff.push(...freshRead.ledgerDiff);
    ledger = { ...freshRead.ledger, pendingSideEffects: [...ledger.pendingSideEffects] };
    if (!revalidation.ok) {
      return { ok: false, status: revalidation.status, reason: revalidation.reason };
    }
    windowObservationId = revalidation.ref.observationId;
    return { ok: true };
  };

  const evaluateGuard = async (
    action: AgentAction,
    anchors: readonly AnchorHit[],
    probe: ProbeOutcome | undefined,
  ): Promise<GuardOutcome> => {
    const effectiveSideEffect = deps.resolveSideEffect?.(action) ?? defaultSideEffect(action);
    const isHostAction = HOST_ACTION_FLOOR[action.kind] !== undefined;
    if (options.chat && !isChatTool(action.kind, deps.pluginHost !== undefined))
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'unknown_tool',
        effectiveSideEffect,
      };
    if (!(TOOL_NAMES as readonly string[]).includes(action.kind)) {
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'unknown_tool',
        effectiveSideEffect,
      };
    }
    // TRD §3.9A rule 4: work opens the host layer plus `done`; game actions are
    // unknown tools here, never silently downgraded.
    if (isWork && WORK_TOOL_ALLOWED[action.kind] !== true) {
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'unknown_tool',
        effectiveSideEffect,
      };
    }
    // A host action without a wired HostPort would otherwise be "dispatched" and
    // silently do nothing; treat the tool as unavailable for this run.
    if (isHostAction && deps.host === undefined) {
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'unknown_tool',
        effectiveSideEffect,
      };
    }
    if (DELEGATED_TOOL_KINDS[action.kind] === true) {
      const needsWorkTools =
        action.kind === 'buildTool' ||
        action.kind === 'verifyTool' ||
        action.kind === 'runTool' ||
        action.kind === 'rollbackTool';
      if (needsWorkTools && deps.workTools === undefined) {
        return {
          kind: 'reject',
          check: 'tool_whitelist',
          code: ERROR.MODEL_TOOL_NOT_ALLOWED,
          detail: 'work_tools_not_wired',
          effectiveSideEffect,
        };
      }
      if (
        (action.kind === 'spawnAgent' ||
          action.kind === 'joinAgent' ||
          action.kind === 'cancelAgent') &&
        deps.workers === undefined
      ) {
        throw new CapyAgentError(ERROR.MODEL_TOOL_NOT_ALLOWED, 'subagent broker is unavailable', {
          detail: 'worker_broker_unavailable',
        });
      }
      if (action.kind === 'invokePlugin' && deps.pluginHost === undefined) {
        return {
          kind: 'reject',
          check: 'tool_whitelist',
          code: ERROR.MODEL_TOOL_NOT_ALLOWED,
          detail: 'plugin_transport_not_wired',
          effectiveSideEffect,
        };
      }
    }
    if (CROSS_PLANE_CONTROL_KINDS[action.kind] === true && deps.crossPlane === undefined) {
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'target_resolver_not_wired',
        effectiveSideEffect,
      };
    }
    if (
      action.kind === 'acquireWindow' &&
      !(
        action.targetId !== undefined &&
        action.mode !== undefined &&
        deps.crossPlane !== undefined
      ) &&
      (protectedObservation || deps.attachWindow === undefined)
    ) {
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'target_resolver_not_wired',
        effectiveSideEffect,
      };
    }
    if (
      (action.kind === 'hold' ||
        action.kind === 'move' ||
        (action.kind === 'wheel' && !action.at) ||
        action.kind === 'chord') &&
      device[action.kind] === undefined
    ) {
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'device_input_unsupported',
        effectiveSideEffect,
      };
    }
    // 通用执行层预检（TRD §5.13）：只读词法检查，不执行命令、不碰文件系统。
    if (action.kind === 'shell' || action.kind === 'launchApp') {
      if (action.cwd !== undefined) {
        const refusal = checkPathFence(
          action.cwd,
          deps.hostPolicy?.allowedRoots,
          deps.hostPolicy?.cwd,
        );
        if (refusal !== undefined) {
          return {
            kind: 'reject',
            check: refusal.check,
            code: refusal.code,
            detail: refusal.detail,
            effectiveSideEffect,
          };
        }
      }
      if (action.kind === 'shell') {
        const refusal = checkShellCommand(action.command);
        if (refusal !== undefined) {
          return {
            kind: 'reject',
            check: refusal.check,
            code: refusal.code,
            detail: refusal.detail,
            effectiveSideEffect,
          };
        }
      }
    } else if (
      action.kind === 'readFile' ||
      action.kind === 'writeFile' ||
      action.kind === 'applyPatch' ||
      action.kind === 'deletePath' ||
      action.kind === 'makeDir' ||
      action.kind === 'searchFiles' ||
      action.kind === 'listDir'
    ) {
      const refusal = checkPathFence(
        action.path,
        deps.hostPolicy?.allowedRoots,
        deps.hostPolicy?.cwd,
      );
      if (refusal !== undefined) {
        return {
          kind: 'reject',
          check: refusal.check,
          code: refusal.code,
          detail: refusal.detail,
          effectiveSideEffect,
        };
      }
    } else if (action.kind === 'movePath') {
      const refusal =
        checkPathFence(action.from, deps.hostPolicy?.allowedRoots, deps.hostPolicy?.cwd) ??
        checkPathFence(action.to, deps.hostPolicy?.allowedRoots, deps.hostPolicy?.cwd);
      if (refusal !== undefined) {
        return {
          kind: 'reject',
          check: refusal.check,
          code: refusal.code,
          detail: refusal.detail,
          effectiveSideEffect,
        };
      }
    }

    const resolvePoint = async (target: TargetAnchor): Promise<TapResolution> => {
      if (
        !deps.resolveVisualAnchor ||
        target.strategy === 'fixed' ||
        target.strategy === 'normalized'
      )
        return resolveTapPoint(target, anchors);
      const leaseId = crossPlaneLeaseId ?? deps.foregroundLeaseId;
      const frameSha256 = observedFrame?.sha256 ?? history.at(-1)?.frame.sha256;
      if (!leaseId || !frameSha256 || (protectedObservation && !crossPlaneObservation))
        return { kind: 'missing' };
      return deps.resolveVisualAnchor(target, signal, { leaseId, frameSha256 });
    };
    let point: RelPoint | undefined;
    resolvedDrag = undefined;
    const anchor =
      action.kind === 'tap'
        ? action.target
        : action.kind === 'wheel'
          ? action.at?.target
          : undefined;
    if (anchor) {
      const resolved = await resolvePoint(anchor);
      if (resolved.kind === 'missing') {
        return {
          kind: 'reject',
          check: 'coordinate_bounds',
          code: ERROR.MODEL_ACTION_INVALID,
          detail: 'anchor_not_found',
          effectiveSideEffect,
        };
      }
      if (resolved.kind === 'out_of_bounds') {
        return {
          kind: 'reject',
          check: 'coordinate_bounds',
          code: ERROR.MODEL_ACTION_INVALID,
          detail: 'coordinate_out_of_bounds',
          effectiveSideEffect,
        };
      }
      point = resolved.point;
    }
    if (action.kind === 'drag') {
      const from = await resolvePoint(action.from);
      const to = await resolvePoint(action.to);
      if (from.kind !== 'point' || to.kind !== 'point') {
        return {
          kind: 'reject',
          check: 'coordinate_bounds',
          code: ERROR.MODEL_ACTION_INVALID,
          detail:
            from.kind === 'missing' || to.kind === 'missing'
              ? 'anchor_not_found'
              : 'coordinate_out_of_bounds',
          effectiveSideEffect,
        };
      }
      resolvedDrag = { from: from.point, to: to.point };
    }

    if (DELEGATED_TOOL_KINDS[action.kind] === true) {
      if (deps.planMode !== undefined && effectiveSideEffect !== 'readOnly') {
        return { kind: 'authorize', effectiveSideEffect };
      }
      if (action.kind !== 'spawnAgent') {
        return { kind: 'pass', effectiveSideEffect };
      }
    }
    // 通用执行动作作用于整台电脑，不依赖已绑定窗口：即使游戏还没打开，
    // `launchApp` 也必须能通过护栏，否则「自己启动游戏」永远做不到。
    // Unified plane (0.2.0): window/vision/input need an acquired probe in work;
    // once acquired, the same window-state checks apply as window runs.
    if (
      !isHostAction &&
      DELEGATED_TOOL_KINDS[action.kind] !== true &&
      CROSS_PLANE_CONTROL_KINDS[action.kind] !== true &&
      action.kind !== 'acquireWindow' &&
      action.kind !== 'done'
    ) {
      if (!usesCrossPlaneDispatch(action)) {
        if (probe === undefined) {
          return {
            kind: 'reject',
            check: 'window_state',
            code: ERROR.ENVIRONMENT_UNSUPPORTED,
            detail: isWork ? 'window_not_acquired' : 'workspace_unavailable',
            effectiveSideEffect,
          };
        }
        if (runContext !== undefined && runContext.activeBinding() !== undefined) {
          const lease = runContext.acquireLease({
            leaseId: `${runId}:window`,
            mode: INPUT_ACTION_KINDS[action.kind] === true ? 'write' : 'read',
            now: timestamp(),
          });
          if (!lease.ok) {
            return {
              kind: 'reject',
              check: 'window_state',
              code: ERROR.DEVICE_BINDING_MISMATCH,
              detail: 'window_lease_conflict',
              effectiveSideEffect,
            };
          }
        }
        const windowQuery: WindowStateQuery =
          deps.windowState ?? ((): Promise<WindowState> => device.queryWindowState());
        const window = await raceAbort(windowQuery(), signal);
        if (!window.windowExists || window.minimized) {
          return {
            kind: 'reject',
            check: 'window_state',
            code: ERROR.DEVICE_WINDOW_LOST,
            detail: 'window_lost',
            effectiveSideEffect,
          };
        }
        if (
          window.clientArea.width !== probe.clientArea.width ||
          window.clientArea.height !== probe.clientArea.height
        ) {
          return {
            kind: 'reject',
            check: 'window_state',
            code: ERROR.ENVIRONMENT_UNSUPPORTED,
            detail: 'window_mode_mismatch',
            effectiveSideEffect,
          };
        }
      }
    }

    // Authorization is a pause, not a failed check; only ask once the step is
    // otherwise executable.
    // Exact-effect gates mediate every producing effect (and sensitive reads);
    // legacy step-level gates keep their older threshold.
    const exactAuthorization = typeof ports.authorization.authorizeEffect === 'function';
    const mustAuthorize = exactAuthorization
      ? effectiveSideEffect !== 'readOnly' ||
        action.kind === 'clipboardRead' ||
        (protectedObservation && action.kind === 'observe') ||
        action.kind === 'screenshot'
      : effectiveSideEffect === 'dangerous' ||
        effectiveSideEffect === 'irreversible' ||
        (protectedObservation && action.kind === 'observe') ||
        HOST_ALWAYS_AUTHORIZE[action.kind] === true;
    if (mustAuthorize && !usesCrossPlaneDispatch(action)) {
      return {
        kind: 'authorize',
        effectiveSideEffect,
        ...(point === undefined ? {} : { point }),
      };
    }
    return {
      kind: 'pass',
      effectiveSideEffect,
      ...(point === undefined ? {} : { point }),
    };
  };

  // ---------------------------------------------------------------- probing

  if (isWork) {
    // TRD §3.9A rule 2: only a workspace precheck, no launch, bind or probe.
    try {
      const context = options.workspace;
      if (context === undefined) {
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          'work run has no workspace context',
          {
            detail: 'workspace_unavailable',
          },
        );
      }
      if (deps.host === undefined) {
        throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'host port is not wired', {
          detail: 'workspace_unavailable',
        });
      }
      if (deps.workspaceProbe === undefined) {
        throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'workspace probe is not wired', {
          detail: 'workspace_unavailable',
        });
      }
      await raceAbort(deps.workspaceProbe.run({ workspace: context, signal }), signal);
      workspace = context;
      envDigest = sha256(stableStringify(workspace));
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      move('start');
      move('probe_failed', undefined, messageOf(error));
      return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.ENVIRONMENT_UNSUPPORTED);
    }
    move('start');
    emit({
      ...base(),
      type: 'run.started',
      mode: request.mode,
      ...(request.workflowRef === undefined ? {} : { workflowRef: request.workflowRef }),
      ...(request.modelProfileId === undefined ? {} : { modelProfileId: request.modelProfileId }),
      workspace,
      ...(resumedFrom === undefined ? {} : { resumedFrom }),
    });
    emit({
      ...base(),
      type: 'workspace.ready',
      root: workspace.root,
      cwd: workspace.cwd,
      allowedRoots: [...workspace.allowedRoots],
    });
  } else {
    try {
      probe = await raceAbort(ports.probe.run({ request, signal }), signal);
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      move('start');
      move('probe_failed', undefined, messageOf(error));
      return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.ENVIRONMENT_UNSUPPORTED);
    }

    move('start');
    envDigest = sha256(stableStringify(probe.envFingerprint));
    envFingerprint = probe.envFingerprint;
    emit({
      ...base(),
      type: 'run.started',
      mode: request.mode,
      ...(request.workflowRef === undefined ? {} : { workflowRef: request.workflowRef }),
      ...(request.modelProfileId === undefined ? {} : { modelProfileId: request.modelProfileId }),
      envFingerprint: probe.envFingerprint,
      ...(resumedFrom === undefined ? {} : { resumedFrom }),
    });
    emit({
      ...base(),
      type: 'probe.completed',
      inputMode: probe.inputMode,
      captureMode: probe.captureMode,
      cacheHit: probe.cacheHit,
      evidenceRefs: probe.evidenceRefs,
      ...(probe.recovery !== undefined ? { recovery: probe.recovery } : {}),
    });
  }
  try {
    // A resumed run must not rewrite the recovery point with `traceSeq: 0`;
    // the next committed step writes the first checkpoint of the new segment.
    if (resume === undefined) await writeCheckpoint('run-start', 0, 0);
  } catch (error) {
    if (isAbort(error, signal)) return abortNow();
    move('probe_failed', undefined, messageOf(error));
    return finish('Failed', messageOf(error), ERROR.STORE_ATOMIC_WRITE_FAILED);
  }
  move('probe_succeeded');

  // -------------------------------------------------------------- round loop

  for (;;) {
    if (signal.aborted) return abortNow();
    await drainWorkerCancels();
    if (signal.aborted) return abortNow();

    stepIndex += 1;
    stepId = `step-${String(stepIndex).padStart(3, '0')}`;
    stepAbort = new AbortController();
    inputSent = false;
    waiting = false;
    currentSideEffect = 'readOnly';
    lastHostExitCode = undefined;
    authorizationRef = undefined;
    denialSummary = undefined;
    denialEscalated = false;
    windowObservationId = undefined;
    crossPlaneDispatchedThisStep = false;
    crossPlaneLastDispatch = undefined;
    const roundStartedAt = timestamp();
    const roundStartMs = clock.now();

    const pausedBetweenSteps = await pauseIfRequested('Observing');
    if (pausedBetweenSteps === 'cancelled') return abortNow();

    // 1. Observing
    let frame: Frame | undefined;
    let frameRef: FrameRef | undefined;
    let read: ObservationRead;
    let goalEvaluation: { passed: boolean; results: AssertionResult[] };
    try {
      if (isWork && probe === undefined) {
        if (
          protectedObservation &&
          crossPlaneObservation &&
          observedFrame &&
          crossPlaneLeaseId === crossPlaneObservation.leaseId &&
          crossPlaneObservation.expiresAt &&
          Date.parse(crossPlaneObservation.expiresAt) > clock.now()
        )
          frameRef = observedFrame;
        // Before acquireWindow: no screenshot, no frame; empty observations.
        // Once composeRun observed a lease, its anchors/OCR feed the next decision.
        read = {
          anchors: crossPlaneObservation === undefined ? [] : [...crossPlaneAnchors],
          ocr: crossPlaneObservation === undefined ? [] : [...crossPlaneOcr],
          ledger,
          ledgerDiff: [],
        };
        goalEvaluation = { passed: false, results: [] };
      } else {
        if (probe === undefined) throw new Error('window probe outcome is missing');
        frame = await raceAbort(device.screenshot({ signal }), signal);
        frameRef = await raceAbort(ports.frames.put(frame), signal);
        if (
          stepIndex === 1 &&
          options.entryAssertions?.length &&
          !(await evaluate(options.entryAssertions, frame)).passed
        )
          throw new CapyAgentError(ERROR.WORKFLOW_ASSERTION_FAILED, '复演前置断言不成立');
        read = await raceAbort(observer.read({ request, frame, ledger, signal }), signal);
        goalEvaluation =
          isWork && (request.goalAssertions ?? []).length === 0
            ? { passed: true, results: [] }
            : await evaluate(request.goalAssertions ?? [], frame);
      }
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      move('observation_completed', undefined, `observation failed: ${messageOf(error)}`);
      move('decision_parse_failed', undefined, messageOf(error));
      return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.DEVICE_CAPTURE_FAILED);
    }
    ledger = { ...read.ledger, pendingSideEffects: [...ledger.pendingSideEffects] };
    if (pendingLedgerDiff.length > 0) {
      read = { ...read, ledgerDiff: [...pendingLedgerDiff, ...read.ledgerDiff] };
      pendingLedgerDiff = [];
    }
    lastGoalPassed = goalEvaluation.passed;
    if (frameRef !== undefined && frame !== undefined) {
      history.push({
        stepId,
        frame: frameRef,
        anchors: read.anchors,
        ocr: read.ocr,
        assertions: goalEvaluation.results,
        ledgerDiff: read.ledgerDiff,
      });
      const windowBinding = runContext?.activeBinding();
      const windowKey = runContext?.activeWindowKey();
      const frameObservation = runContext?.recordObservation({
        kind: 'window_frame',
        label: `window:${windowBinding?.hwndHex ?? 'bound'}`,
        summary: `frame ${frameRef.sha256.slice(0, 12)} ${frameRef.width}x${frameRef.height}, anchors=${read.anchors.length}, ocr=${read.ocr.length}`,
        capturedAt: timestamp(),
        ttlMs: 30_000,
        evidence: { frameSha256: frameRef.sha256 },
        data: {
          subject: windowBinding?.title ?? windowBinding?.processName ?? 'window',
          clientArea: { width: frame.width, height: frame.height },
          captureMode: frame.mode,
          anchors: read.anchors,
          ocr: read.ocr,
        },
        metadata: {
          ...(runContext === undefined ? {} : { scopeRev: runContext.scopeRev }),
          evidenceHash: frameRef.sha256,
          ...(windowKey === undefined ? {} : { generation: windowKey.generation }),
        },
      });
      if (frameObservation !== undefined) windowObservationId = frameObservation.id;
    }
    if (goalEvaluation.results.length > 0) {
      runContext?.recordObservation({
        kind: 'assertion',
        label: 'goal',
        summary: goalEvaluation.results
          .map((result) => `${result.kind}:${result.passed ? 'passed' : 'failed'}`)
          .join(', '),
        capturedAt: timestamp(),
        ttlMs: 30_000,
        data: { passed: goalEvaluation.passed },
      });
    }
    emit({
      ...base(),
      type: 'observe.completed',
      ...(frameRef === undefined ? {} : { frameRef }),
      assertions: goalEvaluation.results,
      ledgerDiff: read.ledgerDiff,
    });
    move('observation_completed');

    // 2. Deciding
    let action: AgentAction;
    let decisionSource: 'model' | 'workflow' | 'human';
    let decisionCallId: string | undefined;
    let acted = false;
    let rejectedByGuard = false;
    let appliedCorrection: string | undefined;

    if (request.mode !== 'explore' && !isWork) {
      const replay = deps.replay;
      if (replay === undefined) {
        move('decision_parse_failed', undefined, 'replay source missing');
        return finish('Failed', 'replay source missing', ERROR.TRACE_INSUFFICIENT);
      }
      let decision: ReplayDecision | undefined;
      try {
        appliedCorrection = control?.consumeCorrection()?.text;
        decision = await raceAbort(
          replay.next({
            runId,
            stepId,
            stepIndex,
            request,
            ...(options.strictReplay && lastVerify
              ? { previousVerifyPassed: lastVerify.passed }
              : {}),
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        move('decision_parse_failed', undefined, messageOf(error));
        return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.TRACE_INSUFFICIENT);
      }
      if (decision === undefined) {
        move('decision_parse_failed', undefined, 'replay has no action for this step');
        return finish('Failed', 'replay has no action for this step', ERROR.TRACE_INSUFFICIENT);
      }
      const invalid = classifyInvalidAction(decision.action);
      if (invalid !== undefined) {
        move('decision_parse_failed', undefined, invalid.code);
        return finish('Failed', 'replay action is invalid', invalid.code);
      }
      const parsed = agentActionSchema.safeParse(decision.action);
      if (!parsed.success) {
        move('decision_parse_failed', undefined, 'replay action is unparseable');
        return finish('Failed', 'replay action is unparseable', ERROR.MODEL_PARSE_FAILED);
      }
      action = parsed.data;
      decisionSource = decision.source;
      decisionCallId = decision.callId;
      emit({
        ...base(),
        type: 'decision.ready',
        source: decisionSource,
        action,
        ...(decisionCallId === undefined ? {} : { callId: decisionCallId }),
      });
      move('decision_ready');
    } else {
      const summaryState = await summarizeTrajectory();
      if (summaryState === 'aborted') return abortNow();
      const available = isWork ? WORK_TOOL_NAMES : TOOL_NAMES;
      const decisionTools: readonly ToolName[] = options.chat
        ? available.filter((tool) => isChatTool(tool, deps.pluginHost !== undefined))
        : available;
      const currentReadLease =
        options.guiWork &&
        crossPlaneLeaseId &&
        runContext?.leaseRefOf(crossPlaneLeaseId)?.mode === 'read'
          ? crossPlaneLeaseId
          : undefined;
      const constraints: ConstraintsLayer = {
        systemPolicy: currentReadLease
          ? `${options.systemPolicy ?? workSystemPolicy(workspace)}\n当前窗口只读租约：${currentReadLease}。观察用 observe，解绑用 releaseWindow。`
          : options.chat
            ? [workSystemPolicy(workspace), options.systemPolicy].filter(Boolean).join('\n')
            : (options.systemPolicy ??
              (isWork
                ? workSystemPolicy(workspace)
                : 'Execute only structured actions that pass every guard check.')),
        dangerousElements: [],
        tools: [...decisionTools],
      };
      const goal: GoalLayer = {
        goalText: request.goal.text,
        taskGoalType: request.goal.taskGoalType ?? request.mode,
        goalAssertions: request.goalAssertions ?? [],
        authorizations: request.authorizationRefs,
      };
      let assembled: ContextResult;
      let contextInput: ContextInput;
      try {
        contextInput = {
          budget: {
            contextWindowTokens: model.profile.capabilities.contextWindowTokens,
            maxOutputTokens: model.profile.capabilities.maxOutputTokens,
            ...(runAgentId === 'main' && options.chat?.explicitImageTokens !== undefined
              ? { explicitImageTokens: options.chat.explicitImageTokens }
              : {}),
          },
          constraints,
          goal,
          skill: options.skill ?? { sections: [] },
          ledger,
          ...(deps.memory === undefined ? {} : { memory: { recall: deps.memory } }),
          latest: {
            frame: frameRef ?? null,
            anchors: read.anchors,
            ocr: read.ocr,
            assertions: goalEvaluation.results,
            capturedAt: frame?.capturedAt ?? timestamp(),
          },
          history,
          ...(options.history === undefined ? {} : { sessionHistory: options.history }),
          trajectory: {
            steps: trajectorySteps.slice(-trajectoryLimit),
            summaries: trajectorySummaries,
            ...(lastToolResult === undefined ? {} : { toolResult: lastToolResult }),
          },
        };
        assembled = assembleDecisionPackage(contextInput);
      } catch (error) {
        move('decision_parse_failed', undefined, messageOf(error));
        return finish(
          'Failed',
          messageOf(error),
          codeOf(error) ?? ERROR.MODEL_CAPABILITY_UNSUPPORTED,
        );
      }
      emit({
        ...base(),
        type: 'context.assembled',
        layerTokens: assembled.report.layerTokens,
        totalTokens: assembled.report.totalTokens,
        compressed: assembled.report.compressed,
        degraded: assembled.report.degraded,
        contextWindowTokens: model.profile.capabilities.contextWindowTokens,
      });

      // Corrections apply to this decision, not its verification or the following round.
      appliedCorrection = control?.consumeCorrection()?.text;
      const lastResult: VerifyResult | undefined =
        appliedCorrection === undefined
          ? lastVerify
          : {
              ...(lastVerify ?? {
                passed: goalEvaluation.passed,
                assertions: goalEvaluation.results,
                attempt: verifyAttempt,
              }),
              correction: appliedCorrection,
            };
      const callStarted = clock.now();
      const callId = `call-${stepId}`;
      modelCalls += 1;
      let output: ActOutput;
      try {
        const act = (id: string) =>
          withOtelSpan('act', () =>
            callModel('act', id, (opts) =>
              model.act(
                {
                  mode: request.mode,
                  package:
                    options.chat && assembled.report.memory.lines.length
                      ? { ...assembled.package, advisoryMemory: assembled.report.memory.lines }
                      : assembled.package,
                  tools: [...decisionTools],
                  ...(lastResult === undefined ? {} : { lastResult }),
                },
                opts,
              ),
            ),
          );
        try {
          output = await act(callId);
        } catch (error) {
          if (
            !options.chat ||
            signal.aborted ||
            !(error instanceof CapyAgentError) ||
            error.detail !== 'context_length_exceeded'
          )
            throw error;
          assembled = recompressAfterContextOverflow(contextInput, {
            hasExternalEffects: possibleEffects,
            error,
          });
          modelCalls++;
          output = await act(callId + '-compact');
        }
      } catch (error) {
        const aborted = isAbort(error, signal);
        const elapsedMs = Math.max(0, clock.now() - callStarted);
        emit({
          ...base(),
          type: 'model.called',
          purpose: 'act',
          callId,
          latencyMs: elapsedMs,
          usage: emptyUsage(),
          outcome: aborted ? 'aborted' : modelFailureOutcome(error),
        });
        if (aborted) return abortNow();
        const code = codeOf(error) ?? ERROR.MODEL_REQUEST_FAILED;
        // 超时不能退化成「空响应」：保留 MODEL_TIMEOUT 码，并把实际等待时间写进
        // reason（模型端口或循环兜底都可能先触发，两者的错误文案不同）。
        const reason =
          code === ERROR.MODEL_TIMEOUT
            ? `model call timed out after ${elapsedMs}ms (limit ${modelTimeoutMs}ms)`
            : messageOf(error);
        move('decision_parse_failed', undefined, reason);
        return finish('Failed', reason, code);
      }

      try {
        await traceModelCall(output.callId, output.usage, 'act', {
          ...(output.cache === undefined ? {} : { cache: output.cache }),
          ...(output.estimate === undefined ? {} : { estimate: output.estimate }),
        });
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        move('decision_parse_failed', undefined, messageOf(error));
        return finish('Failed', messageOf(error), ERROR.STORE_ATOMIC_WRITE_FAILED);
      }

      const invalid = classifyInvalidAction(output.action);
      let parsedAction: AgentAction | undefined;
      if (invalid === undefined) {
        const parsed = agentActionSchema.safeParse(output.action);
        if (parsed.success) parsedAction = parsed.data;
      }
      emit({
        ...base(),
        type: 'model.called',
        purpose: 'act',
        callId: output.callId,
        latencyMs: Math.max(0, clock.now() - callStarted),
        usage: output.usage,
        outcome: parsedAction === undefined ? 'parse_failed' : 'ok',
        ...(output.cache === undefined ? {} : { cache: output.cache }),
        ...(output.estimate === undefined ? {} : { estimate: output.estimate }),
      });
      if (parsedAction === undefined) {
        const failure = invalid ?? { code: ERROR.MODEL_PARSE_FAILED };
        move('decision_parse_failed', undefined, failure.code);
        return finish('Failed', 'model action is invalid', failure.code);
      }

      action = parsedAction;
      decisionSource = 'model';
      decisionCallId = output.callId;
      emit({
        ...base(),
        type: 'decision.ready',
        source: decisionSource,
        action,
        callId: output.callId,
        usage: output.usage,
      });
      move('decision_ready');
    }

    // 3. Guarding
    const pausedBeforeGuard = await pauseIfRequested('Guarding');
    if (pausedBeforeGuard === 'cancelled') return abortNow();

    const workDoneGoals =
      isWork && action.kind === 'done'
        ? [...(request.goalAssertions ?? []), ...(action.expectedPost ?? [])]
        : undefined;
    // Authorize the actual read, not the model's claim that the task is done.
    const verificationRead =
      protectedObservation &&
      probe === undefined &&
      workDoneGoals?.length &&
      crossPlaneLeaseId !== undefined
        ? {
            kind: 'observe' as const,
            leaseId: crossPlaneLeaseId,
            expectedPost: workDoneGoals,
            sideEffect: 'readOnly' as const,
            reason: '读取当前窗口以验证完成条件',
          }
        : undefined;
    const guardedAction = verificationRead ?? action;
    let guardOutcome: GuardOutcome;
    let journalId: string | undefined;
    try {
      guardOutcome = await evaluateGuard(guardedAction, read.anchors, probe);
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      // A guard that cannot read the window is a lost window, not a crash; the
      // round still commits through Verifying before the run stops.
      fatalError ??= {
        code: codeOf(error) ?? ERROR.DEVICE_WINDOW_LOST,
        message: messageOf(error),
      };
      guardOutcome = {
        kind: 'reject',
        check: 'window_state',
        code: codeOf(error) ?? ERROR.DEVICE_WINDOW_LOST,
        detail: 'window_lost',
        effectiveSideEffect: defaultSideEffect(action),
      };
    }

    const effectiveSideEffect = guardOutcome.effectiveSideEffect;
    const point = guardOutcome.kind === 'reject' ? undefined : guardOutcome.point;
    consumeForegroundGrant = undefined;
    let consumeBeforeSend: (() => void) | undefined;
    const prepareDispatch = async () => {
      if (
        !options.chat ||
        journalId ||
        (effectiveSideEffect === 'readOnly' &&
          action.kind !== 'spawnAgent' &&
          action.kind !== 'acquireWindow')
      )
        return;
      journalId = randomUUID();
      await options.chat.journal.recordIntent({
        runId,
        stepId,
        actionId: journalId,
        actionDigest: sha256(stableStringify(action)),
        intent: action.kind,
        sideEffect: effectiveSideEffect,
        recordedAt: timestamp(),
      });
      await options.chat.journal.recordDispatch(runId, journalId, 'dispatching', {
        recordedAt: timestamp(),
      });
    };
    const markNotSent = async () => {
      if (options.chat && journalId)
        await options.chat.journal.recordDispatch(runId, journalId, 'not_sent', {
          recordedAt: timestamp(),
        });
    };
    // 步骤级中断与记录结果先于护栏结果声明：护栏通过后也要在进入 Acting 前消费取消。
    let afterFrameRef: FrameRef | undefined;
    let status: 'success' | 'failed' | 'interrupted' = 'success';
    let interrupted = false;
    let interruptBoundary: 'A' | 'B' | 'C' | undefined;
    let pendingInterrupt: PendingSideEffect | undefined;
    let cancelRequest: StepCancelRequest | undefined;
    if (guardOutcome.kind === 'reject') {
      rejectedByGuard = true;
      emit({
        ...base(),
        type: 'guard.rejected',
        check: guardOutcome.check,
        code: guardOutcome.code,
        ...(guardOutcome.detail === undefined ? {} : { detail: guardOutcome.detail }),
      });
      move('guard_rejected');
    } else if (guardOutcome.kind === 'authorize') {
      const actionDigest = sha256(stableStringify(guardedAction));
      if (windowObservationId !== undefined) {
        runContext?.setObservationActionDigest(windowObservationId, actionDigest);
      }
      move('authorization_required');
      const priorDenials = authorizationDenials.get(actionDigest) ?? 0;
      if (priorDenials >= AUTHORIZATION_DENIAL_LIMIT) {
        // Hard invariant at the gate (Issue #88): an action the user already
        // refused twice is never put in front of them again, even if a future
        // change lets a round continue past the escalation below.
        denialEscalated = true;
        rejectedByGuard = true;
        denialSummary = denialNoticeOf(action, actionDigest, true);
        emit({
          ...base(),
          type: 'guard.rejected',
          check: 'dangerous_authorization',
          code: ERROR.AUTHORIZATION_REQUIRED,
          detail: 'denial_retry_limit',
        });
        move('authorization_refused');
      } else {
        let granted = false;
        let decided = false;
        let consumeFailed = false;
        let prompted = true;
        let authId = `auth-${stepId}`;
        let effect: Effect | undefined;
        let grantId: string | undefined;
        let planDeniedReason: string | undefined;
        const planControlled = deps.planMode !== undefined;
        const exactGate = typeof ports.authorization.authorizeEffect === 'function';
        try {
          if (deps.planMode !== undefined) {
            effect = await buildEffect(
              guardedAction,
              effectiveSideEffect,
              verificationRead !== undefined,
            );
            const decision = await raceAbort(
              deps.planMode.authorizeDispatch(
                effect,
                signal,
                options.chat ? { beforeConsume: prepareDispatch } : {},
              ),
              signal,
            );
            if (decision.allowed) {
              granted = true;
              authId = decision.grantId;
              grantId = decision.grantId;
              prompted = false;
              decided = true;
            } else {
              granted = false;
              authId = `plan-${effect.id}`;
              prompted = false;
              decided = true;
              planDeniedReason = decision.reason;
            }
          } else if (exactGate) {
            effect = await buildEffect(
              guardedAction,
              effectiveSideEffect,
              verificationRead !== undefined,
            );
            const decision = await raceAbort(
              ports.authorization.authorizeEffect!(effect, signal),
              signal,
            );
            authId = decision.authId;
            granted = decision.granted;
            prompted = decision.prompted !== false;
            grantId = decision.grantId;
            decided = true;
          } else {
            const decision = await raceAbort(
              ports.authorization.request({
                runId,
                stepId,
                actionDigest,
                sideEffect: guardOutcome.effectiveSideEffect,
              }),
              signal,
            );
            authId = decision.authId;
            granted = decision.granted;
            decided = true;
          }
        } catch (error) {
          if (isAbort(error, signal)) return abortNow();
          fatalError ??= {
            code: codeOf(error) ?? ERROR.AUTHORIZATION_REQUIRED,
            message: messageOf(error),
          };
        }
        if (prompted) {
          emit({
            ...base(),
            type: 'authorization.required',
            authId,
            actionDigest,
            sideEffect: guardOutcome.effectiveSideEffect,
            ...(request.workflowRef === undefined
              ? {}
              : { workflowVersion: request.workflowRef.version }),
          });
        }
        let authorizationFailure:
          | { readonly check: string; readonly detail: string; readonly summary: string }
          | undefined =
          planDeniedReason === undefined
            ? undefined
            : {
                check: 'dangerous_authorization',
                detail: planDeniedReason,
                summary: `plan mode refused this ${action.kind}: ${planDeniedReason}`,
              };
        if (granted) {
          // The window can change while the card is open; re-check before input.
          // Host actions do not target the bound window; acquireWindow has no
          // bound window yet; `done` sends nothing.
          if (
            probe !== undefined &&
            HOST_ACTION_FLOOR[action.kind] === undefined &&
            action.kind !== 'acquireWindow' &&
            action.kind !== 'done'
          ) {
            const window = await raceAbort(device.queryWindowState(), signal);
            if (!window.windowExists || window.minimized) {
              move('dispatch_failed', undefined, 'window lost after authorization');
              return finish('Failed', 'window lost after authorization', ERROR.DEVICE_WINDOW_LOST);
            }
          }
          let revalidated: { ok: true } | { ok: false; status: string; reason: string };
          try {
            revalidated = await revalidateBeforeActing(action, actionDigest);
          } catch (error) {
            if (isAbort(error, signal)) return abortNow();
            throw error;
          }
          if (!revalidated.ok) {
            if (
              !planControlled &&
              exactGate &&
              grantId !== undefined &&
              effect !== undefined &&
              typeof ports.authorization.consumeEffect === 'function'
            ) {
              try {
                // Burn the old grant explicitly; it must never dispatch this effect.
                ports.authorization.consumeEffect(grantId, effect);
              } catch {
                // Already revoked/stale: equally unusable.
              }
            }
            granted = false;
            authorizationFailure = {
              check: 'observation_revalidation',
              detail: revalidated.status,
              summary: `observation changed after authorization (${revalidated.status}): ${revalidated.reason}; the old grant was voided, re-observe before retrying.`,
            };
          }
        }
        if (
          granted &&
          !planControlled &&
          exactGate &&
          typeof ports.authorization.consumeEffect === 'function'
        ) {
          if (grantId === undefined || effect === undefined) {
            granted = false;
            consumeFailed = true;
          } else {
            try {
              const consume = ports.authorization.consumeEffect.bind(
                ports.authorization,
                grantId,
                effect,
              );
              if (options.chat) consumeBeforeSend = consume;
              else if (
                options.strictReplay &&
                INPUT_ACTION_KINDS[action.kind] &&
                options.foreground
              )
                consumeForegroundGrant = consume;
              else consume();
            } catch (error) {
              if (isAbort(error, signal)) return abortNow();
              granted = false;
              consumeFailed = true;
            }
          }
        }
        if (granted) {
          authorizationDenials.delete(actionDigest);
          authorizationRef = authId;
          move('authorization_granted');
        } else {
          await markNotSent();
          rejectedByGuard = true;
          if (authorizationFailure !== undefined) {
            denialSummary = authorizationFailure.summary;
            emit({
              ...base(),
              type: 'guard.rejected',
              check: 'window_state',
              code: ERROR.AUTHORIZATION_REQUIRED,
              detail: authorizationFailure.detail,
            });
          } else {
            // A gate error is a fail-closed refusal too, but it must not count as
            // the user's decision; the run ends on `fatalError` anyway.
            if (decided) {
              const denials = priorDenials + 1;
              authorizationDenials.set(actionDigest, denials);
              const retryLimit = denials >= AUTHORIZATION_DENIAL_LIMIT;
              denialSummary = denialNoticeOf(action, actionDigest, retryLimit);
              denialEscalated = retryLimit;
            }
            emit({
              ...base(),
              type: 'guard.rejected',
              check: 'dangerous_authorization',
              code: ERROR.AUTHORIZATION_REQUIRED,
              detail: consumeFailed
                ? 'authorization_recheck_failed'
                : denialEscalated === true
                  ? 'denial_retry_limit'
                  : 'dangerous_step_unconfirmed',
            });
          }
          move('authorization_refused');
        }
      }
    } else {
      // 护栏通过后、进入 Acting 前是取消的安全点；同时复核观察是否仍然等价。
      const actionDigest = sha256(stableStringify(action));
      if (windowObservationId !== undefined) {
        runContext?.setObservationActionDigest(windowObservationId, actionDigest);
      }
      let revalidated: { ok: true } | { ok: false; status: string; reason: string };
      try {
        revalidated = await revalidateBeforeActing(action, actionDigest);
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        throw error;
      }
      if (!revalidated.ok) {
        rejectedByGuard = true;
        denialSummary = `observation changed before dispatch (${revalidated.status}): ${revalidated.reason}; re-observe before retrying.`;
        emit({
          ...base(),
          type: 'guard.rejected',
          check: 'window_state',
          code: ERROR.AUTHORIZATION_REQUIRED,
          detail: revalidated.status,
        });
        move('guard_rejected');
      } else {
        cancelRequest = control?.takeCancelStep();
        if (cancelRequest !== undefined) {
          interrupted = true;
          interruptBoundary = 'A';
          status = 'interrupted';
          move('step_cancelled');
        } else {
          move('guard_passed');
        }
      }
    }

    if (rejectedByGuard) status = 'failed';

    // 4. Acting
    if (currentState() === 'Acting') {
      currentSideEffect = effectiveSideEffect;
      // 授权路径可能在等待期间收到取消；派发前再消费一次。
      cancelRequest = control?.takeCancelStep();
      if (cancelRequest !== undefined) {
        await markNotSent();
        interrupted = true;
        interruptBoundary = 'A';
        status = 'interrupted';
        move('step_cancelled');
      } else {
        let dispatch: DispatchOutcome;
        lastHostSummary = undefined;
        lastToolResult = undefined;
        try {
          if (options.chat) {
            await prepareDispatch();
            try {
              signal.throwIfAborted();
              consumeBeforeSend?.();
            } catch (error) {
              await markNotSent();
              throw error;
            }
            if (journalId) possibleEffects = true;
          }
          dispatch =
            action.kind === 'done'
              ? await dispatchAction(action, point, probe)
              : await withOtelSpan(
                  'tool',
                  () => dispatchAction(action, point, probe),
                  (result) => result.kind === 'sent',
                );
          if (options.chat && journalId) {
            await options.chat.journal.recordDispatch(
              runId,
              journalId,
              dispatch.kind === 'unknown'
                ? 'unknown'
                : dispatch.kind === 'cancelled' ||
                    (dispatch.kind === 'tool_failed' && dispatch.notSent)
                  ? 'not_sent'
                  : 'sent',
              { recordedAt: timestamp() },
            );
          }
        } catch (error) {
          if (isAbort(error, signal)) return abortNow();
          move('dispatch_failed', undefined, messageOf(error));
          return finish(
            'Failed',
            messageOf(error),
            codeOf(error) ?? ERROR.DEVICE_INPUT_UNAVAILABLE,
          );
        }
        if (dispatch.kind === 'cancelled') {
          // 边界 B：等待被 cancelStep 结束，未发出输入。
          interrupted = true;
          interruptBoundary = 'B';
          status = 'interrupted';
          move('step_cancelled');
        } else if (dispatch.kind === 'tool_failed') {
          // 工具错误（补丁不匹配、文件不存在等）回填给模型，不终止整次运行。
          status = 'failed';
          acted = true;
          move('action_dispatched');
        } else {
          emit({
            ...base(),
            type: 'action.dispatched',
            // work has no device input mode; only window runs report one.
            ...(probe === undefined ? {} : { inputMode: probe.inputMode }),
            sideEffect: effectiveSideEffect,
            dispatchMs: dispatch.dispatchMs,
          });
          if (dispatch.kind === 'failed') {
            status = 'failed';
            move('dispatch_failed', undefined, `dispatch failed: ${dispatch.code}`);
            return finish('Failed', `dispatch failed: ${dispatch.code}`, dispatch.code);
          }
          if (dispatch.kind === 'unknown') {
            if (
              (options.strictReplay || options.chat) &&
              effectiveSideEffect !== 'irreversible' &&
              effectiveSideEffect !== 'dangerous'
            ) {
              move('cancel');
              return finish(
                'Aborted',
                '输入结果不明；请先核对目标状态，不得自动重试',
                ERROR.DEVICE_TIMEOUT,
              );
            }
            if (effectiveSideEffect === 'irreversible' || effectiveSideEffect === 'dangerous') {
              pendingInterrupt = {
                stepId,
                actionDigest: sha256(stableStringify(action)),
                sideEffect: effectiveSideEffect,
                status: 'unknown',
                confirmation: 'pending',
                recordedAt: timestamp(),
              };
              ledger = {
                ...ledger,
                pendingSideEffects: [...ledger.pendingSideEffects, pendingInterrupt],
              };
              emit({
                ...base(),
                type: 'side_effect.interrupted',
                boundary: 'C',
                pendingSideEffect: pendingInterrupt,
              });
              move('cancel', { hasPendingSideEffect: true });
              return finish(
                'Aborted',
                'side effect outcome unknown; confirmation required',
                ERROR.DEVICE_TIMEOUT,
              );
            }
          }
          inputSent = INPUT_ACTION_KINDS[action.kind] === true;
          acted = true;
          move('action_dispatched');
        }
      }
    } else if (rejectedByGuard) {
      status = 'failed';
      lastHostSummary = undefined;
      lastToolResult = undefined;
      // 被护栏拒绝的一轮没有输入；顺手清掉排队中的取消请求，避免落到下一轮。
      control?.takeCancelStep();
      if (denialSummary !== undefined) {
        // A refused authorization is this step's result, not a vanished round:
        // the Trace keeps it and the next decision sees why not to retry.
        lastToolResult = {
          stepId,
          actionKind: action.kind,
          ok: false,
          summary: denialSummary,
          truncated: false,
          errorCode: ERROR.AUTHORIZATION_REQUIRED,
        };
        lastHostSummary = briefOf(denialSummary);
      }
    }

    // 5. Verifying
    let verifyFrame: Frame | undefined;
    let frameStability: FrameStability | undefined;
    let verify: VerifyResult;
    if (currentState() === 'Verifying' && acted) {
      const queuedCancel = control?.takeCancelStep();
      if (queuedCancel !== undefined) {
        interrupted = true;
        interruptBoundary = 'C';
        status = 'interrupted';
      }
      try {
        if (crossPlaneDispatchedThisStep) {
          const result = crossPlaneLastDispatch as CrossPlaneDispatchOutcome | undefined;
          const hasPost = (action.expectedPost ?? []).length > 0;
          const verdictResults = result?.verdict?.results;
          verify = {
            passed:
              status !== 'failed' &&
              (result?.verified === true || (!hasPost && result?.dispatched === true)),
            assertions: verdictResults === undefined ? [] : [...verdictResults],
            attempt: verifyAttempt,
          };
          if (!verify.passed) status = 'failed';
        } else if (isWork && probe === undefined) {
          // Before acquireWindow there is no frame. A work `done` may still
          // declare expectedPost goal assertions: verify them on a fresh frame
          // of the active lease, never accept the model's claim.
          if (workDoneGoals?.length && crossPlaneLeaseId !== undefined) {
            const readSignal = stepSignal();
            readSignal.throwIfAborted();
            verifyFrame = await raceAbort(
              verificationRead
                ? deps.crossPlane!.captureForVerification(verificationRead.leaseId, readSignal)
                : device.screenshot({ signal: readSignal }),
              readSignal,
            );
            afterFrameRef = await raceAbort(ports.frames.put(verifyFrame), signal);
            waiting = true;
            const evaluation = await evaluate(workDoneGoals, verifyFrame, stepSignal());
            verify = {
              passed: evaluation.passed,
              assertions: evaluation.results,
              attempt: verifyAttempt,
            };
            if (!evaluation.passed) status = 'failed';
          } else if (workDoneGoals?.length) {
            // Declared goal assertions without a bound window cannot be verified.
            verify = { passed: false, assertions: [], attempt: verifyAttempt };
            status = 'failed';
          } else {
            verify = { passed: status !== 'failed', assertions: [], attempt: verifyAttempt };
          }
        } else {
          if (
            action.kind === 'tap' ||
            action.kind === 'key' ||
            action.kind === 'hold' ||
            action.kind === 'drag' ||
            action.kind === 'chord' ||
            action.kind === 'wheel' ||
            action.kind === 'wait'
          ) {
            waiting = true;
            if (settleMs > 0) await raceAbort(device.wait(settleMs, stepSignal()), stepSignal());
            // 动作后立即截图会拍到重绘中的旧帧（红箭头问题的根源）。
            // 等画面先变化、再连续两帧相同才当作后置帧；超时则用最后一帧并留痕。
            if (stableFrameTimeoutMs > 0) {
              const settled = await raceAbort(
                device.screenshotStable({
                  timeoutMs: stableFrameTimeoutMs,
                  signal: stepSignal(),
                  ...(options.stableFramePollIntervalMs !== undefined
                    ? { pollIntervalMs: options.stableFramePollIntervalMs }
                    : {}),
                }),
                stepSignal(),
              );
              // 帧存储只接受纯 Frame（严格校验），稳定判定单独走 verify.frameStability。
              const { stable, observedChange, polls, elapsedMs, ...plainFrame } = settled;
              verifyFrame = plainFrame;
              frameStability = { stable, observedChange, polls, elapsedMs };
            } else {
              verifyFrame = await raceAbort(
                device.screenshot({ signal: stepSignal() }),
                stepSignal(),
              );
            }
            afterFrameRef = await raceAbort(ports.frames.put(verifyFrame), signal);
          } else {
            verifyFrame = frame;
          }
          if (verifyFrame === undefined) throw new Error('verification frame is missing');
          const assertionsToCheck =
            action.kind === 'done'
              ? isWork
                ? (action.expectedPost ?? [])
                : (request.goalAssertions ?? [])
              : // 通用执行层的 expectedPost 可选；缺省视为无断言要验。
                (action.expectedPost ?? []);
          waiting = true;
          const evaluation = await evaluate(assertionsToCheck, verifyFrame, stepSignal());
          verify = {
            passed: evaluation.passed,
            assertions: evaluation.results,
            attempt: verifyAttempt,
            ...(frameStability === undefined ? {} : { frameStability }),
          };
          if (!evaluation.passed) status = 'failed';
        }
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        if (stepAborted()) {
          // “立即中断”停止了等待：后置断言记为未知，不假设成立（TRD §4.3）。
          verify = { passed: false, assertions: [], attempt: verifyAttempt };
          interrupted = true;
          interruptBoundary = 'C';
          status = 'interrupted';
        } else {
          fatalError ??= {
            code: codeOf(error) ?? ERROR.WORKFLOW_ASSERTION_FAILED,
            message: messageOf(error),
          };
          verify = { passed: false, assertions: [], attempt: verifyAttempt };
          status = 'failed';
        }
      } finally {
        waiting = false;
      }
      // 验证期间到达的非立即取消：断言已经跑完，仍在下一轮前生效。
      if (!interrupted && control?.takeCancelStep() !== undefined) {
        interrupted = true;
        interruptBoundary = 'C';
        status = 'interrupted';
      }
      // 已发的不可逆/危险步骤被中断且结果未确认：进入待确认副作用。
      if (
        interrupted &&
        (effectiveSideEffect === 'irreversible' || effectiveSideEffect === 'dangerous') &&
        (!verify.passed || queuedCancel?.immediate === true)
      ) {
        pendingInterrupt = {
          stepId,
          actionDigest: sha256(stableStringify(action)),
          sideEffect: effectiveSideEffect,
          status: 'possibly_executed',
          confirmation: 'pending',
          recordedAt: timestamp(),
        };
        ledger = {
          ...ledger,
          pendingSideEffects: [...ledger.pendingSideEffects, pendingInterrupt],
        };
      }
    } else {
      verify = { passed: false, assertions: [], attempt: verifyAttempt };
    }
    verifyAttempt += 1;
    const pendingCorrection = control?.pendingCorrection()?.text;
    if (interrupted && interruptBoundary !== undefined) {
      emit({
        ...base(),
        type: 'side_effect.interrupted',
        boundary: interruptBoundary,
        ...(pendingInterrupt === undefined ? {} : { pendingSideEffect: pendingInterrupt }),
      });
    }
    lastVerify = verify;
    emit({
      ...base(),
      type: 'verify.completed',
      passed: verify.passed,
      assertions: verify.assertions,
      attempt: verify.attempt,
      ...(verify.frameStability === undefined ? {} : { frameStability: verify.frameStability }),
      ...(pendingCorrection === undefined ? {} : { correction: pendingCorrection }),
    });

    // 6. Record: trace, checkpoint, budget
    if (lastToolResult) options.chat?.onTool(lastToolResult);
    if (
      options.strictReplay &&
      (rejectedByGuard ||
        interrupted ||
        !acted ||
        (status === 'failed' &&
          (request.mode !== 'rerun' || lastToolResult?.ok === false || action.kind === 'done')))
    ) {
      fatalError ??= {
        code:
          guardOutcome.kind === 'reject'
            ? guardOutcome.code
            : rejectedByGuard
              ? ERROR.AUTHORIZATION_REQUIRED
              : ERROR.WORKFLOW_ASSERTION_FAILED,
        message: '复演停止：动作被拒、未派发或验证失败',
      };
    }
    await attemptLedger.recordStep();
    stepCounts.total = stepIndex;
    if (status === 'success') stepCounts.succeeded += 1;
    else if (status === 'interrupted') stepCounts.interrupted += 1;
    else stepCounts.failed += 1;
    let traceSeq = ports.trace.seq + 1;
    const hostAudit =
      acted && isHostAction(action)
        ? traceHostActionOf(action, effectiveSideEffect, authorizationRef, lastHostExitCode)
        : undefined;
    try {
      traceSeq = await raceAbort(
        ports.trace.appendStep({
          seq: traceSeq,
          ...(pendingResumeMarker === undefined ? {} : { resumedFrom: pendingResumeMarker }),
          startedAt: roundStartedAt,
          durationMs: Math.max(0, clock.now() - roundStartMs),
          ...(frameRef === undefined ? {} : { beforeFrame: frameRef }),
          ...(afterFrameRef === undefined ? {} : { afterFrame: afterFrameRef }),
          action: toRecordedAction(action, rejectedByGuard),
          assertionResults: verify.assertions,
          ...(traceLedgerDiff(read.ledgerDiff) === undefined
            ? {}
            : { ledgerDiff: traceLedgerDiff(read.ledgerDiff) }),
          ...(hostAudit === undefined ? {} : { hostAction: hostAudit }),
          ...(lastToolResult === undefined ? {} : { toolResult: lastToolResult }),
          status,
          ...(appliedCorrection === undefined ? {} : { correction: appliedCorrection }),
        }),
        signal,
      );
      pendingResumeMarker = undefined;
      runContext?.recordTraceSeq(traceSeq);
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      fatalError ??= { code: ERROR.STORE_ATOMIC_WRITE_FAILED, message: messageOf(error) };
    }
    try {
      await writeCheckpoint(stepId, verify.attempt, traceSeq);
      if (options.chat && journalId && fatalError === undefined && !interrupted) {
        await options.chat.journal.recordVerification(runId, journalId, {
          passed: verify.passed,
          assertions: verify.assertions,
          recordedAt: timestamp(),
        });
      }
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      fatalError ??= { code: ERROR.STORE_ATOMIC_WRITE_FAILED, message: messageOf(error) };
    }
    const budget = baseBudget(await refreshBudget());
    runContext?.updateBudget(budget);
    emit({
      ...base(),
      type: 'budget.updated',
      stepsUsed: budget.stepsUsed,
      durationMs: budget.durationMs,
      tokensUsed: budget.tokensUsed,
      costUsed: budget.costUsed,
    });
    publishProgress();
    const brief = truncateText(
      lastHostSummary === undefined
        ? `${action.kind}: ${action.reason}`
        : `${action.kind}: ${lastHostSummary}`,
      200,
    );
    const previousStep = trajectorySteps.at(-1);
    if (
      previousStep !== undefined &&
      previousStep.actionKind === action.kind &&
      previousStep.result === status &&
      previousStep.brief === brief
    ) {
      // Polling and repeated cache-hit reads carry the same line; one entry
      // with a count costs less than N identical entries (Issue #47).
      previousStep.repeatCount = (previousStep.repeatCount ?? 1) + 1;
    } else {
      trajectorySteps.push({
        stepId,
        seq: traceSeq,
        actionKind: action.kind,
        result: status,
        brief,
        evidence: [{ stepId, seq: traceSeq }],
      });
    }

    // 7. Terminate check: goal and no-progress before the next round.
    if (fatalError !== undefined) {
      move('unrecoverable', undefined, fatalError.message);
      return finish('Failed', fatalError.message, fatalError.code);
    }

    if (denialEscalated) {
      // The user refused this exact action twice: the refusal is committed above
      // (Trace + ToolResult), and the run stops without a third authorization.
      move('unrecoverable', undefined, 'authorization refused repeatedly');
      return finish(
        'Failed',
        'authorization was refused twice for the same action; the run stopped instead of asking again',
        ERROR.AUTHORIZATION_REQUIRED,
      );
    }

    if (pendingInterrupt !== undefined) {
      move('cancel', { hasPendingSideEffect: true });
      return finish('Aborted', 'side effect interrupted; confirmation required');
    }

    let goalPassed = false;
    if (acted && action.kind === 'done') {
      if (isWork) {
        if (workDoneGoals?.length) {
          // Work may only enter Done when its declared goal assertions passed.
          if (verify.passed) {
            move('goal_asserted');
            return finish('Done');
          }
        } else {
          // No goal assertions declared: preserve the explicit unverified marker.
          move('goal_asserted');
          return finish('Done', 'unverified_work_completion');
        }
      } else {
        goalPassed = verify.passed;
      }
    } else if (verifyFrame !== undefined) {
      try {
        goalPassed =
          isWork && (request.goalAssertions ?? []).length === 0
            ? verify.passed
            : (await evaluate(request.goalAssertions ?? [], verifyFrame)).passed;
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        move('unrecoverable', undefined, messageOf(error));
        return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.WORKFLOW_ASSERTION_FAILED);
      }
    } else {
      goalPassed = lastGoalPassed;
    }
    if (
      goalPassed &&
      (!options.strictReplay || (acted && action.kind === 'done' && verify.passed))
    ) {
      move('goal_asserted');
      return finish('Done');
    }

    // Verifying 中收到的纠正：先进入 CorrectionPending，下一轮重新观察后再决策
    // （禁止 Verifying -> Acting，TRD §4.10A）。
    if (control?.pendingCorrection() !== undefined) {
      move('correction_requested');
      move('round_restart');
      continue;
    }

    // interrupted 步骤不计入无进展步数，也不重置计数（TRD §4.3）。
    // TRD §3.9A rule 7: no-progress detection is off in work (no game ledger).
    if (!isWork && !interrupted && !options.strictReplay) {
      const verdict = detector.observe(
        {
          stepId,
          actionKind: action.kind,
          actionDigest: sha256(stableStringify(action)),
          ledgerDiff: read.ledgerDiff,
          counts: acted && action.kind !== 'wait',
        },
        ledger,
      );
      if (verdict.detected) {
        emit({
          ...base(),
          type: 'no_progress.detected',
          windowStepCount: verdict.windowStepCount,
          progressFieldsSnapshot: verdict.progressFieldsSnapshot,
          repeatedActionCount: verdict.repeatedActionCount,
        });
        if (request.mode !== 'explore' || forcedStrategy) {
          move('no_progress');
          return finish(
            'Failed',
            `no progress: ${verdict.reason}`,
            ERROR.WORKFLOW_ASSERTION_FAILED,
          );
        }
        forcedStrategy = true;
        detector.reset();
        // The next decision sees it as `lastResult.correction` (TRD §4.3).
        lastVerify = {
          ...verify,
          correction: `No progress detected (${verdict.reason}); change strategy and do not repeat the same action.`,
        };
      }
    }

    if (interrupted) move('verification_failed', undefined, 'step interrupted by cancelStep');
    else if (verify.passed) move('verification_passed');
    else move('verification_failed');
  }
}

function modelFailureOutcome(
  error: unknown,
): 'parse_failed' | 'timeout' | 'request_failed' | 'auth_failed' | 'capability_unsupported' {
  if (!(error instanceof CapyAgentError)) return 'request_failed';
  switch (error.code) {
    case ERROR.MODEL_PARSE_FAILED:
      return 'parse_failed';
    case ERROR.MODEL_TIMEOUT:
      return 'timeout';
    case ERROR.MODEL_AUTH_FAILED:
      return 'auth_failed';
    case ERROR.MODEL_CAPABILITY_UNSUPPORTED:
      return 'capability_unsupported';
    default:
      return 'request_failed';
  }
}
