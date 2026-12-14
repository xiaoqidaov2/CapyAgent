import type { FrameRef, RelPoint, SideEffectLevel, TerminalState } from '../../contracts/common.js';
import type {
  DevicePort,
  EnvFingerprint,
  Frame,
  InputDispatchResult,
  InputOptions,
  WindowState,
} from '../../contracts/device.js';
import { ERROR, type ErrorCode, LingyiError, messageOf } from '../../contracts/errors.js';
import type { FileReadResult, HostAction, HostPolicy, HostPort } from '../../contracts/host.js';
import { HOST_ACTION_KINDS } from '../../contracts/host.js';
import type {
  ActOutput,
  AgentAction,
  AnchorHit,
  CacheObservation,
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
  Correction,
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
import type { Assertion, AssertionResult, TargetAnchor } from '../../contracts/workflow.js';
import { type BudgetExhaustedBy, BudgetMeter } from './budget.js';
import {
  assembleDecisionPackage,
  type ContextResult,
  MAX_STAGE_SUMMARIES,
  MAX_STAGE_SUMMARY_TOKENS,
  type ObservationRecord,
  truncateText,
} from './context.js';
import type { LoopControlChannel, StepCancelRequest } from './control.js';
import { checkPathFence, checkShellCommand } from './host-guard.js';
import { ledgerDigest, sha256, stableStringify } from './integrity.js';
import { NoProgressDetector } from './no-progress.js';
import type {
  ArtifactStore,
  LoopPorts,
  ProbeOutcome,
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
  }): Promise<ReplayDecision | undefined>;
}

export type LoopDependencies = {
  ports: LoopPorts;
  model: ModelPort;
  device: DevicePort;
  observer: ObservationPort;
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
  /** Runtime side-effect escalation (TRD §4.4); defaults to the action kind floor. */
  resolveSideEffect?: (action: AgentAction) => SideEffectLevel;
  /** Required for `rerun` and `record`; the loop never calls the model then. */
  replay?: ReplaySource;
};

export type LoopResume = {
  /** Checkpoint the run continues from; ledger, counters and budget come from it. */
  checkpoint: RunCheckpoint;
  /** Meter start so `durationMs` continues instead of restarting (TRD §4.6). */
  budgetStartedAt: number;
};

export type LoopRunOptions = {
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
  | 'budget'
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
  | { kind: 'tool_failed'; code: ErrorCode; dispatchMs: number }
  /** cancelStep ended a wait before any input left the process (boundary B). */
  | { kind: 'cancelled'; dispatchMs: number };

type TapResolution =
  | { kind: 'point'; point: RelPoint }
  | { kind: 'missing' }
  | { kind: 'out_of_bounds' };

let runSequence = 0;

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
  return error instanceof LingyiError ? error.code : undefined;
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

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  code: ErrorCode,
  message: string,
): Promise<T> {
  if (signal.aborted) {
    consumeLateRejection(promise);
    return Promise.reject(abortError());
  }
  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  let settled = false;
  const finishOnce = (): boolean => {
    if (settled) return false;
    settled = true;
    signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
    return true;
  };
  // Do not unref: the timer is what keeps the process alive while a call hangs.
  // With unref, a stalled model call lets Node exit instead of firing the timeout,
  // which is the opposite of what a timeout is for.
  const timer = setTimeout(() => {
    if (finishOnce()) reject(new LingyiError(code, message, { retryable: true }));
  }, timeoutMs);
  const onAbort = (): void => {
    if (finishOnce()) reject(abortError());
  };
  signal.addEventListener('abort', onAbort, { once: true });
  promise.then(
    (value) => {
      if (finishOnce()) resolve(value);
    },
    (error: unknown) => {
      if (finishOnce()) reject(error);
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
 * `work` tool whitelist (TRD §3.9A rule 4): the fourteen host actions plus
 * `done`. Game actions need a bound window, so they are unknown tools here.
 */
export const WORK_TOOL_NAMES: readonly ToolName[] = [...HOST_ACTION_KINDS, 'done'];

const WORK_TOOL_ALLOWED: Readonly<Record<string, true>> = Object.fromEntries(
  WORK_TOOL_NAMES.map((kind) => [kind, true]),
) as Record<string, true>;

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
  }
}

function budgetDetail(exhaustedBy: BudgetExhaustedBy): string {
  switch (exhaustedBy) {
    case 'steps':
      return 'step_budget_exceeded';
    case 'tokens':
      return 'model_budget_exceeded';
    case 'duration':
      return 'duration_budget_exceeded';
    case 'cost':
      return 'cost_budget_exceeded';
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

function resolveTapPoint(target: TargetAnchor, anchors: readonly AnchorHit[]): TapResolution {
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
    case 'key':
      return { ...base, keys: action.keys };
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
  const { ports, device, model, observer } = deps;
  const { signal } = options;
  const clock = ports.clock;
  const timestamp = (): string => nowIso(clock);
  const startedAt = timestamp();
  const runId = options.runId ?? `run-${clock.now().toString(36)}-${++runSequence}`;
  const modelTimeoutMs = options.modelTimeoutMs ?? 30_000;
  const assertionTimeoutMs = options.assertionTimeoutMs ?? 2_000;
  const settleMs = options.settleMs ?? 0;
  const stableFrameTimeoutMs = options.stableFrameTimeoutMs ?? 1_000;
  const maxDispatchRetries = options.maxDispatchRetries ?? 1;
  const trajectoryLimit = Math.max(1, options.trajectoryLimit ?? 8);
  const summaryEverySteps = Math.max(1, options.summaryEverySteps ?? trajectoryLimit);
  const control = options.control;
  const resume = options.resume;
  const resumedFrom = resume?.checkpoint.traceSeq;

  const meter = new BudgetMeter(
    request.budget,
    clock,
    resume?.budgetStartedAt,
    resume === undefined
      ? undefined
      : {
          steps: resume.checkpoint.budget.stepsUsed,
          tokens: resume.checkpoint.budget.tokensUsed,
          costUsed: resume.checkpoint.budget.costUsed,
        },
  );
  const detector = new NoProgressDetector({
    ...(options.progressFields === undefined ? {} : { progressFields: options.progressFields }),
    ...(options.noProgressWindowSteps === undefined
      ? {}
      : { windowSteps: options.noProgressWindowSteps }),
  });

  let state: RunState = 'Idle';
  let stepId = '';
  let stepIndex = resume?.checkpoint.budget.stepsUsed ?? 0;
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
  let correction: string | undefined;
  let appliedCorrection: Correction | undefined;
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
  const trajectorySteps: TrajectoryStep[] = [];
  /** Stage summaries of steps older than the recent window (max two). */
  let trajectorySummaries: string[] = [];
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
      budget: meter.snapshot(),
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
      budget: meter.snapshot(),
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
      budget: meter.snapshot(),
      envFingerprint: envDigest,
      traceSeq,
      createdAt: timestamp(),
    };
    await raceAbort(ports.checkpoints.write(checkpoint), signal);
    emit({
      ...base(),
      type: 'checkpoint.written',
      seq: checkpointSeq,
      ledgerHash: sha256(stableStringify(ledger)),
      budget: meter.snapshot(),
    });
    checkpointSeq += 1;
  };

  /**
   * 安全点暂停（TRD §4.3）：写 checkpoint，等 resume，暂停时长不进 duration
   * 预算。返回 `'cancelled'` 表示暂停期间整个运行被取消，调用方应结束运行。
   */
  const pauseIfRequested = async (resumeState: RunState): Promise<'resumed' | 'cancelled'> => {
    if (control === undefined || !control.pauseRequested()) return 'resumed';
    meter.pause();
    move('pause');
    try {
      await writeCheckpoint(stepId === '' ? 'run-start' : stepId, verifyAttempt, ports.trace.seq);
      publishProgress();
      await control.whenResumed(signal);
    } catch (error) {
      if (isAbort(error, signal)) return 'cancelled';
      throw error;
    } finally {
      meter.resume();
    }
    move('resume', { resumeState }, 'resumed from pause');
    publishProgress();
    return 'resumed';
  };

  const traceModelCall = async (
    callId: string,
    usage: Usage,
    purpose: 'act' | 'summarize',
    extras: { cache?: CacheObservation; estimate?: TokenEstimate } = {},
  ): Promise<void> => {
    await raceAbort(
      ports.trace.appendModelCall({
        callId,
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
      const output = await raceWithTimeout(
        model.summarize(
          {
            steps,
            previousSummaries: trajectorySummaries,
            maxTokens: MAX_STAGE_SUMMARY_TOKENS,
          },
          {
            signal,
            timeoutMs: modelTimeoutMs,
            parseRetries: 0,
            sessionId: request.sessionId,
          },
        ),
        modelTimeoutMs,
        signal,
        ERROR.MODEL_TIMEOUT,
        `model summary exceeded ${modelTimeoutMs}ms`,
      );
      meter.recordUsage(output.usage);
      if (!output.degraded) {
        const text = truncateText(output.text.trim(), MAX_STAGE_SUMMARY_TOKENS);
        if (text.length > 0) {
          trajectorySummaries = [...trajectorySummaries, text].slice(-MAX_STAGE_SUMMARIES);
          outcome = 'ok';
        }
      }
      try {
        await traceModelCall(output.callId, output.usage, 'summarize', {
          ...(output.cache === undefined ? {} : { cache: output.cache }),
          ...(output.estimate === undefined ? {} : { estimate: output.estimate }),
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
      });
    } catch (error) {
      if (isAbort(error, signal)) return 'aborted';
      outcome = 'request_failed';
      const failure = error instanceof LingyiError ? error : undefined;
      if (failure?.code === ERROR.MODEL_TIMEOUT) outcome = 'timeout';
      else if (failure?.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED) {
        outcome = 'capability_unsupported';
      }
      emit({
        ...base(),
        type: 'model.called',
        purpose: 'summarize',
        callId,
        latencyMs: Math.max(0, clock.now() - callStarted),
        usage: emptyUsage(),
        outcome,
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
  let lastHostSummary: string | undefined;
  let lastToolResult: ToolResult | undefined;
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
      summary: outcome.summary,
      truncated: outcome.truncated ?? false,
      ...(artifact === undefined ? {} : { artifact }),
      ...(outcome.cached === true ? { cached: true } : {}),
      ...(outcome.cacheStepId === undefined ? {} : { cacheStepId: outcome.cacheStepId }),
      ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
    };
    lastHostSummary = briefOf(outcome.summary);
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
      throw new LingyiError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'host port is not wired');
    }
    try {
      switch (action.kind) {
        case 'launchApp': {
          const result = await raceAbort(
            host.launch({
              executable: action.executable,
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
          const result = await raceAbort(
            host.runShell({
              command: action.command,
              ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
              ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
            }),
            signal,
          );
          readCache.clear();
          lastHostExitCode = result.exitCode ?? undefined;
          const formatted = formatShellResult(result);
          await publishToolResult(action, {
            ok: true,
            summary: formatted.text,
            truncated: formatted.truncated,
            full: { command: action.command, ...result },
          });
          return { ok: true };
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
          await raceAbort(
            host.writeFile({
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
          const result = await raceAbort(
            host.applyPatch({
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
          const result = await raceAbort(host.deletePath({ path: action.path }), signal);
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
          const result = await raceAbort(
            host.movePath({ from: action.from, to: action.to }),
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
          const result = await raceAbort(host.makeDir({ path: action.path }), signal);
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
            detail: error instanceof LingyiError ? error.detail : undefined,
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
          throw new LingyiError(ERROR.MODEL_ACTION_INVALID, 'tap has no resolved point', {
            detail: 'anchor_not_found',
          });
        }
        return raceAbort(device.click(point, inputOptions(probe)), signal);
      }
      case 'key':
        return raceAbort(device.key(action.keys, inputOptions(probe)), signal);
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

  const dispatchAction = async (
    action: AgentAction,
    point: RelPoint | undefined,
    probe: ProbeOutcome | undefined,
  ): Promise<DispatchOutcome> => {
    if (HOST_ACTION_FLOOR[action.kind] !== undefined) {
      const started = clock.now();
      const outcome = await dispatchHost(action);
      const dispatchMs = Math.max(0, clock.now() - started);
      return outcome.ok
        ? { kind: 'sent', dispatchMs }
        : { kind: 'tool_failed', code: outcome.code, dispatchMs };
    }
    if (probe === undefined) {
      // `done` ends a work run without any input; every other non-host action
      // is rejected by the work whitelist before dispatch.
      if (action.kind === 'done') return { kind: 'sent', dispatchMs: 0 };
      throw new LingyiError(ERROR.ENVIRONMENT_UNSUPPORTED, 'window probe outcome is missing');
    }
    let attempts = 0;
    for (;;) {
      const started = clock.now();
      let result: InputDispatchResult;
      try {
        result = await dispatchOnce(action, point, probe);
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

  const evaluateGuard = async (
    action: AgentAction,
    anchors: readonly AnchorHit[],
    probe: ProbeOutcome | undefined,
  ): Promise<GuardOutcome> => {
    const effectiveSideEffect = deps.resolveSideEffect?.(action) ?? defaultSideEffect(action);
    const isHostAction = HOST_ACTION_FLOOR[action.kind] !== undefined;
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

    let point: RelPoint | undefined;
    if (!isWork && action.kind === 'tap') {
      const resolved = resolveTapPoint(action.target, anchors);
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

    const exhaustedBy = meter.exhausted();
    if (exhaustedBy !== undefined) {
      return {
        kind: 'reject',
        check: 'budget',
        code: ERROR.BUDGET_EXCEEDED,
        detail: budgetDetail(exhaustedBy),
        effectiveSideEffect,
      };
    }

    // 通用执行动作作用于整台电脑，不依赖已绑定窗口：即使游戏还没打开，
    // `launchApp` 也必须能通过护栏，否则「自己启动游戏」永远做不到。
    // TRD §3.9A rule 5: work skips the window-state check entirely.
    if (!isHostAction && !isWork) {
      if (probe === undefined) {
        return {
          kind: 'reject',
          check: 'window_state',
          code: ERROR.ENVIRONMENT_UNSUPPORTED,
          detail: 'workspace_unavailable',
          effectiveSideEffect,
        };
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

    // Authorization is a pause, not a failed check; only ask once the step is
    // otherwise executable so a spent budget never opens a confirmation card.
    const mustAuthorize =
      effectiveSideEffect === 'dangerous' ||
      effectiveSideEffect === 'irreversible' ||
      HOST_ALWAYS_AUTHORIZE[action.kind] === true;
    if (mustAuthorize) {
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

  let probe: ProbeOutcome | undefined;
  if (isWork) {
    // TRD §3.9A rule 2: only a workspace precheck, no launch, bind or probe.
    try {
      const context = options.workspace;
      if (context === undefined) {
        throw new LingyiError(ERROR.ENVIRONMENT_UNSUPPORTED, 'work run has no workspace context', {
          detail: 'workspace_unavailable',
        });
      }
      if (deps.host === undefined) {
        throw new LingyiError(ERROR.ENVIRONMENT_UNSUPPORTED, 'host port is not wired', {
          detail: 'workspace_unavailable',
        });
      }
      if (deps.workspaceProbe === undefined) {
        throw new LingyiError(ERROR.ENVIRONMENT_UNSUPPORTED, 'workspace probe is not wired', {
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
      budgetPolicy: request.budget,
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
      budgetPolicy: request.budget,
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

    stepIndex += 1;
    stepId = `step-${String(stepIndex).padStart(3, '0')}`;
    stepAbort = new AbortController();
    inputSent = false;
    waiting = false;
    currentSideEffect = 'readOnly';
    appliedCorrection = undefined;
    lastHostExitCode = undefined;
    authorizationRef = undefined;
    denialSummary = undefined;
    denialEscalated = false;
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
      if (isWork) {
        // TRD §3.9A rule 3: no screenshot, no lock, no frame; empty observations.
        read = { anchors: [], ocr: [], ledger, ledgerDiff: [] };
        goalEvaluation = { passed: false, results: [] };
      } else {
        if (probe === undefined) throw new Error('window probe outcome is missing');
        frame = await raceAbort(device.screenshot({ signal }), signal);
        frameRef = await raceAbort(ports.frames.put(frame), signal);
        read = await raceAbort(observer.read({ request, frame, ledger, signal }), signal);
        goalEvaluation = await evaluate(request.goalAssertions ?? [], frame);
      }
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      move('observation_completed', undefined, `observation failed: ${messageOf(error)}`);
      move('decision_parse_failed', undefined, messageOf(error));
      return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.DEVICE_CAPTURE_FAILED);
    }
    ledger = { ...read.ledger, pendingSideEffects: [...ledger.pendingSideEffects] };
    lastGoalPassed = goalEvaluation.passed;
    if (frameRef !== undefined) {
      history.push({
        stepId,
        frame: frameRef,
        anchors: read.anchors,
        ocr: read.ocr,
        assertions: goalEvaluation.results,
        ledgerDiff: read.ledgerDiff,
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

    const exhaustedBeforeDecision = meter.exhausted();
    if (exhaustedBeforeDecision === undefined) {
      // 纠正只在下一次决策生效（applyAt: 'nextDecision'），绝不撤回已发输入。
      const injected = control?.consumeCorrection();
      if (injected !== undefined) {
        appliedCorrection = injected;
        correction = injected.text;
      }
    }
    if (exhaustedBeforeDecision !== undefined) {
      // No model call after the budget is spent. The synthetic read-only action
      // still travels the registered edges so the run ends as BudgetExhausted.
      action = {
        kind: 'done',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: `budget exhausted: ${exhaustedBeforeDecision}`,
      };
      decisionSource = 'human';
      move('decision_ready', undefined, `budget exhausted before deciding`);
    } else if (request.mode !== 'explore' && !isWork) {
      const replay = deps.replay;
      if (replay === undefined) {
        move('decision_parse_failed', undefined, 'replay source missing');
        return finish('Failed', 'replay source missing', ERROR.TRACE_INSUFFICIENT);
      }
      let decision: ReplayDecision | undefined;
      try {
        decision = await raceAbort(replay.next({ runId, stepId, stepIndex, request }), signal);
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
      const decisionTools: readonly ToolName[] = isWork ? WORK_TOOL_NAMES : TOOL_NAMES;
      const constraints: ConstraintsLayer = {
        systemPolicy:
          options.systemPolicy ??
          (isWork
            ? workSystemPolicy(workspace)
            : 'Execute only structured actions that pass every guard check.'),
        dangerousElements: [],
        tools: [...decisionTools],
        budget: request.budget,
        budgetRemaining: meter.remaining(),
      };
      const goal: GoalLayer = {
        goalText: request.goal.text,
        taskGoalType: request.goal.taskGoalType ?? request.mode,
        goalAssertions: request.goalAssertions ?? [],
        authorizations: request.authorizationRefs,
      };
      let assembled: ContextResult;
      try {
        assembled = assembleDecisionPackage({
          budget: {
            contextWindowTokens: model.profile.capabilities.contextWindowTokens,
            maxOutputTokens: model.profile.capabilities.maxOutputTokens,
          },
          constraints,
          goal,
          skill: options.skill ?? { sections: [] },
          ledger,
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
        });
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
      });

      const callStarted = clock.now();
      const callId = `call-${stepId}`;
      modelCalls += 1;
      let output: ActOutput;
      try {
        output = await raceWithTimeout(
          model.act(
            {
              mode: request.mode,
              package: assembled.package,
              tools: [...decisionTools],
              budgetRemaining: meter.remaining(),
              ...(lastVerify === undefined ? {} : { lastResult: lastVerify }),
            },
            { signal, timeoutMs: modelTimeoutMs, parseRetries: 1, sessionId: request.sessionId },
          ),
          modelTimeoutMs,
          signal,
          ERROR.MODEL_TIMEOUT,
          `model call exceeded ${modelTimeoutMs}ms`,
        );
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

      // A correction applies to exactly one decision (TRD §4.3 applyAt).
      correction = undefined;
      meter.recordUsage(output.usage);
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

    let guardOutcome: GuardOutcome;
    try {
      guardOutcome = await evaluateGuard(action, read.anchors, probe);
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
      const actionDigest = sha256(stableStringify(action));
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
        let authId = `auth-${stepId}`;
        try {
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
        } catch (error) {
          if (isAbort(error, signal)) return abortNow();
          fatalError ??= {
            code: codeOf(error) ?? ERROR.AUTHORIZATION_REQUIRED,
            message: messageOf(error),
          };
        }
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
        if (granted) {
          authorizationDenials.delete(actionDigest);
          authorizationRef = authId;
          move('authorization_granted');
          // The window can change while the card is open; re-check before input.
          // Host actions do not target the bound window, so nothing to re-check.
          if (HOST_ACTION_FLOOR[action.kind] === undefined) {
            const window = await raceAbort(device.queryWindowState(), signal);
            if (!window.windowExists || window.minimized) {
              move('dispatch_failed', undefined, 'window lost after authorization');
              return finish('Failed', 'window lost after authorization', ERROR.DEVICE_WINDOW_LOST);
            }
          }
        } else {
          rejectedByGuard = true;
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
            detail: denialEscalated === true ? 'denial_retry_limit' : 'dangerous_step_unconfirmed',
          });
          move('authorization_refused');
        }
      }
    } else {
      // 护栏通过后、进入 Acting 前是取消的安全点：取消请求在这里直接提交为
      // interrupted，状态走 Guarding→Verifying，绝不进入 Acting（TRD §4.3）。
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

    if (rejectedByGuard) status = 'failed';

    // 4. Acting
    if (currentState() === 'Acting') {
      currentSideEffect = effectiveSideEffect;
      // 授权路径可能在等待期间收到取消；派发前再消费一次。
      cancelRequest = control?.takeCancelStep();
      if (cancelRequest !== undefined) {
        interrupted = true;
        interruptBoundary = 'A';
        status = 'interrupted';
        move('step_cancelled');
      } else {
        let dispatch: DispatchOutcome;
        lastHostSummary = undefined;
        lastToolResult = undefined;
        try {
          dispatch = await dispatchAction(action, point, probe);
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
        if (isWork) {
          // TRD §3.9A rule 7: no frame and no goal assertion. A successful tool
          // step is a passed step; a failed one is fed back to the model next round.
          verify = { passed: status !== 'failed', assertions: [], attempt: verifyAttempt };
        } else {
          if (action.kind === 'tap' || action.kind === 'key' || action.kind === 'wait') {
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
              ? (request.goalAssertions ?? [])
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
    const correctionForVerify = appliedCorrection?.text ?? control?.pendingCorrection()?.text;
    if (correctionForVerify !== undefined) verify = { ...verify, correction: correctionForVerify };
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
      ...(verify.correction === undefined ? {} : { correction: verify.correction }),
    });

    // 6. Record: trace, checkpoint, budget
    meter.recordStep();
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
          ...(appliedCorrection === undefined ? {} : { correction: appliedCorrection.text }),
        }),
        signal,
      );
      pendingResumeMarker = undefined;
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      fatalError ??= { code: ERROR.STORE_ATOMIC_WRITE_FAILED, message: messageOf(error) };
    }
    try {
      await writeCheckpoint(stepId, verify.attempt, traceSeq);
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      fatalError ??= { code: ERROR.STORE_ATOMIC_WRITE_FAILED, message: messageOf(error) };
    }
    const budget = meter.snapshot();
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

    // 7. Terminate check: goal, budget, no-progress, then next round.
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
        // TRD §3.9A rule 7: `done` ends the run but proves nothing on screen.
        move('goal_asserted');
        return finish('Done', 'unverified_work_completion');
      }
      goalPassed = verify.passed;
    } else if (!isWork && verifyFrame !== undefined) {
      try {
        goalPassed = (await evaluate(request.goalAssertions ?? [], verifyFrame)).passed;
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        move('unrecoverable', undefined, messageOf(error));
        return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.WORKFLOW_ASSERTION_FAILED);
      }
    } else {
      goalPassed = lastGoalPassed;
    }
    if (goalPassed) {
      move('goal_asserted');
      return finish('Done');
    }

    const exhaustedBy = meter.exhausted();
    if (exhaustedBy !== undefined) {
      move('budget_exhausted');
      return finish('BudgetExhausted', `budget exhausted: ${exhaustedBy}`, ERROR.BUDGET_EXCEEDED);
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
    if (!isWork && !interrupted) {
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
        correction = `No progress detected (${verdict.reason}); change strategy and do not repeat the same action.`;
        // The next decision sees it as `lastResult.correction` (TRD §4.3).
        if (lastVerify !== undefined) lastVerify = { ...lastVerify, correction };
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
  if (!(error instanceof LingyiError)) return 'request_failed';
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
