import type { EvidenceRef, FrameRef, Region, SideEffectLevel } from '../../contracts/common.js';
import type {
  CaptureMode,
  ClientArea,
  EnvFingerprint,
  Frame,
  InputMode,
  ProbeRecoveryResult,
  WindowBinding,
  WindowState,
} from '../../contracts/device.js';
import type { Effect } from '../../contracts/effect.js';
import type { AcquireWindowAction, ToolArtifactRef } from '../../contracts/model.js';
import type { RunCheckpoint, RunEvent, RunRequest, WorkspaceContext } from '../../contracts/run.js';
import type { ModelCallRecord, TraceStep } from '../../contracts/trace.js';
import type { Assertion, AssertionResult } from '../../contracts/workflow.js';

/**
 * Ports the Agent Loop drives (TRD §4.1). Each one is owned by another layer and
 * injected by the composition root, so the loop itself never touches the device
 * host, a model SDK or the filesystem — and tests run with fakes only.
 */

/** Injected clock (TRD §2.8): business code never reads the system time directly. */
export interface Clock {
  now(): number;
}

/** Consumers of the 16 run events (GUI, CLI, Trace, report). */
export interface EventSink {
  emit(event: RunEvent): void;
}

/** Content-addressed frame store; the loop only keeps `FrameRef`s (TRD §9.1). */
export interface FrameStore {
  put(frame: Frame): Promise<FrameRef>;
}

/** Append-only Trace writer (TRD §3.6, §5.5). */
export interface TraceSink {
  /** Last committed trace sequence number; 0 before the first step. */
  readonly seq: number;
  /** Append one step and return its `seq` (contiguous from 1). */
  appendStep(step: TraceStep): Promise<number>;
  appendModelCall(record: ModelCallRecord): Promise<void>;
}

/** Atomic checkpoint writer (TRD §4.6, §9.3). */
export interface CheckpointStore {
  write(checkpoint: RunCheckpoint): Promise<void>;
}

/** Full tool-output store; the model gets a bounded excerpt plus this reference. */
export interface ArtifactStore {
  put(args: {
    runId: string;
    stepId: string;
    name: string;
    content: string;
  }): Promise<ToolArtifactRef>;
}

/** Assertion evaluation (TRD §4.5, §5.2); owned by the assertion engine. */
export interface AssertionEvaluator {
  evaluate(args: {
    assertions: Assertion[];
    frame: Frame;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<AssertionEvaluation>;
}

export type AssertionEvaluation = {
  passed: boolean;
  results: AssertionResult[];
};

/** Result of the probe phase (TRD §4.2 `Probing`, §6.4). */
export type ProbeOutcome = {
  inputMode: InputMode;
  captureMode: CaptureMode;
  cacheHit: boolean;
  evidenceRefs: EvidenceRef[];
  envFingerprint: EnvFingerprint;
  clientArea: ClientArea;
  /** 探测后目标恢复结果；缓存命中时没有执行恢复，字段缺省。 */
  recovery?: ProbeRecoveryResult;
};

/** Device probe chain, owned by the device layer (TRD §6.4). */
export interface RuntimeProbe {
  run(args: { request: RunRequest; signal: AbortSignal }): Promise<ProbeOutcome>;
}

/**
 * Workspace precheck for `work` runs (TRD §3.9A rule 2): the roots exist and are
 * writable, `cwd` stays inside one root, and the host layer is wired. It replays
 * no device probe and captures nothing.
 */
export interface WorkspaceProbe {
  run(args: { workspace: WorkspaceContext; signal: AbortSignal }): Promise<void>;
}

export type AuthorizationRequest = {
  runId: string;
  stepId: string;
  actionDigest: string;
  sideEffect: SideEffectLevel;
  targetRegion?: Region;
};

export type AuthorizationDecision = {
  authId: string;
  granted: boolean;
  reason?: string;
  /** Exact-effect receipt id; consumed once by the trusted dispatcher. */
  grantId?: string;
  /** False when policy allowed a rule/read-only effect without a prompt. */
  prompted?: boolean;
  /** Server-side effect bound to the decision. */
  effect?: Effect;
};

/**
 * Per-step authorization gate (TRD §4.10A). The GUI confirmation card and the
 * scheduler resolve here; the loop never sends input while waiting.
 *
 * 0.2.0 exact-effect gates implement `authorizeEffect`/`consumeEffect`: the old
 * step-level `request` remains for legacy hosts and tests.
 */
export interface AuthorizationGate {
  request(args: AuthorizationRequest): Promise<AuthorizationDecision>;
  /** Optional exact-effect authorization (hard deny → scope/plan → rule/ask). */
  authorizeEffect?(effect: Effect, signal: AbortSignal): Promise<AuthorizationDecision>;
  /** One-time pre-dispatch consumption; throws when revoked/changed/expired. */
  consumeEffect?(grantId: string, effect: Effect): void;
  /** Scope revision bound into effects by this gate (default 0). */
  readonly scopeRev?: number;
}

/** Everything the loop needs from the outside world. */
export type LoopPorts = {
  clock: Clock;
  events: EventSink;
  frames: FrameStore;
  trace: TraceSink;
  checkpoints: CheckpointStore;
  assertions: AssertionEvaluator;
  probe: RuntimeProbe;
  authorization: AuthorizationGate;
};

/** Runtime target acquisition (0.2.0 unified execution plane): resolve → authorize → claim. */
export type AttachWindowRequest = {
  runId: string;
  stepId: string;
  action: AcquireWindowAction;
  authorizationRef?: string;
};

export type AttachWindowResult = {
  binding: WindowBinding;
  probe: ProbeOutcome;
  /** Human/model-readable summary fed back as the step's tool result. */
  summary: string;
  launched: boolean;
};

export interface WindowAttachPort {
  acquire(args: { request: AttachWindowRequest; signal: AbortSignal }): Promise<AttachWindowResult>;
}

/** Read-only window query used by guard check 5 (TRD §4.4). */
export type WindowStateQuery = () => Promise<WindowState>;
