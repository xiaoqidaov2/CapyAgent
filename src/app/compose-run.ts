import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { RunMode } from '../contracts/common.js';
import type {
  DevicePort,
  DragOptions,
  Frame,
  InputDispatchResult,
  InputOptions,
  WindowBinding,
} from '../contracts/device.js';
import {
  CAPYAGENT_TOOL_VERSION,
  type Effect,
  effectSchema,
  MAX_APPROVAL_TTL_MS,
} from '../contracts/effect.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { LeaseMode, Owner, Scope } from '../contracts/execution.js';
import type { GameProfileRef } from '../contracts/game.js';
import type { HostPort } from '../contracts/host.js';
import type {
  RecognitionRequest,
  RecognitionResult,
  Recognizer,
} from '../contracts/recognition.js';
import {
  type CrossPlaneToolRequest,
  crossPlaneToolRequestSchema,
  FRAME_OBSERVATION_TTL_MS,
  type Intent,
  type LeaseRef,
  type ObservationRef,
  type TargetRef,
  type TargetResolution,
  type WindowKey,
  type WindowLease,
} from '../contracts/run-context.js';
import type { Assertion } from '../contracts/workflow.js';
import type { AttemptLedger } from '../core/loop/attempt-ledger.js';
import { AttemptLedger as AttemptLedgerClass } from '../core/loop/attempt-ledger.js';
import {
  classifyRecovery,
  type FailureClassification,
  type RecoveryPlan,
  RecoveryTracker,
} from '../core/loop/control.js';
import { defaultScopeForRoots, EffectRuleStore } from '../core/loop/policy.js';
import type {
  CheckpointStore,
  Clock,
  EventSink,
  FrameStore,
  LoopPorts,
  ProbeOutcome as PortProbeOutcome,
  RuntimeProbe,
  TraceSink,
  WindowAttachPort,
} from '../core/loop/ports.js';
import { RunContext, stableDigest } from '../core/run-context.js';
import { FileCheckpointStore } from '../core/trace/checkpoint.js';
import { FileFrameStore } from '../core/trace/frame-store.js';
import { FileTraceSink } from '../core/trace/trace-sink.js';
import {
  createAssertionEvaluator,
  evaluateFreshAssertions,
  type FreshAssertionVerdict,
} from '../core/verify/assertions.js';
import {
  type ConfirmHandler,
  EffectAuthorizationGate,
  type RecheckHandler,
} from './authorization.js';
import type { RunConfig } from './config-authority.js';
import { DesktopCoordinator } from './desktop-coordinator.js';
import { AssertionLedgerWriter } from './ledger-update.js';
import { AppObserver, type LeaseObservation, type LeaseRefreshResult } from './observer.js';
import {
  createTargetDiscovery,
  type GuiWindowIdentity,
  type LaunchAuthorizationInfo,
  type ProcessSnapshot,
  type TargetAttachOptions,
  type TargetDiscovery,
  type TargetDiscoveryDeps,
  type TargetWindowClaim,
  type WindowDetail,
} from './target-resolver.js';

/**
 * T12 unified cross-plane composition.
 *
 * `composeRun` builds one Loop execution plane shared by terminal/host tools and
 * desktop actions: one coordinator, one exact-effect authorization gate, one
 * attempt ledger, one Trace/checkpoint store, one Host and a lazy device
 * factory. Pure work never starts the device; desktop targets and leases are
 * server-validated references, never model-supplied window identity.
 */

export type RecognizerFactory = (leaseId: string) => Recognizer;

export type ComposeRunOptions = {
  readonly clock?: Clock;
  readonly events?: EventSink;
  readonly dataRoot?: string;
  readonly runId?: string;
  readonly sessionId?: string;
  /** RunContext mode: `work` by default; window runs pass explore/record/replay/rerun. */
  readonly mode?: RunMode;
  readonly workspaceRoot?: string;
  readonly allowedRoots?: readonly string[];
  readonly scope?: Scope;
  readonly unattended?: boolean;
  readonly coordinator?: DesktopCoordinator;
  readonly authorization?: LoopPorts['authorization'];
  readonly host?: HostPort;
  readonly ledger?: AttemptLedger;
  /** Lazy device factory: invoked only when a desktop path actually needs it. */
  readonly deviceFactory?: () => DevicePort;
  /** When false the caller keeps ownership of the device lifecycle (ports.close()). */
  readonly disposeDevice?: boolean;
  readonly recognizer?: Recognizer;
  readonly recognizerFactory?: RecognizerFactory;
  readonly assertions?: LoopPorts['assertions'];
  readonly probe?: RuntimeProbe;
  readonly trace?: TraceSink;
  readonly checkpoints?: CheckpointStore;
  /** Base frame store used by the loop; defaults to `<dataRoot>/frames/<runId>`. */
  readonly baseFrames?: FrameStore;
  readonly frames?: (leaseId: string) => FrameStore;
  readonly targets?: TargetDiscovery;
  readonly windows?: TargetDiscoveryDeps['windows'];
  readonly processes?: TargetDiscoveryDeps['processes'];
  readonly shortcuts?: TargetDiscoveryDeps['shortcuts'];
  readonly windowDetails?: TargetDiscoveryDeps['windowDetails'];
  readonly retainGuiWindowIdentity?: boolean;
  readonly gameProfileRef?: GameProfileRef;
  readonly allowedExecutables?: readonly string[];
  readonly targetTtlMs?: number;
  readonly probeFor?: (
    args: Parameters<NonNullable<TargetAttachOptions['probeFor']>>[0],
  ) => Promise<PortProbeOutcome | undefined>;
  readonly assertActiveBinding?: (binding: WindowBinding) => void;
  /** Only explicit observe calls supply images to a chat model. Recheck on every provider send. */
  readonly onObservedFrame?: (
    sha256: string,
    bytes: Uint8Array,
    current: () => Promise<boolean>,
  ) => void;
  readonly confirm?: ConfirmHandler;
  readonly legacyConfirm?: (request: {
    runId: string;
    stepId: string;
    actionDigest: string;
    sideEffect: 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
  }) => Promise<boolean>;
  readonly promptTimeoutMs?: number;
  readonly approvalTtlMs?: number;
  readonly recheck?: RecheckHandler;
  readonly frameMaxAgeMs?: number;
  /** Linux XTEST dispatch requires a coordinator-owned foreground token. */
  readonly foregroundOnly?: boolean;
};

export type LeaseAcquisition = {
  readonly lease: LeaseRef;
  readonly launched: boolean;
  readonly summary: string;
  readonly observation?: ObservationRef;
  readonly leaseId: string;
};

export type TargetDiscoveryView = {
  readonly status: TargetResolution['status'];
  readonly targets: readonly TargetRef[];
  readonly selectedTargetId?: string;
  readonly reason?: string;
  readonly selectionReason?: string;
};

export type ObserveResult = {
  readonly leaseId: string;
  readonly observation: ObservationRef;
  readonly summary: string;
  readonly anchors: LeaseObservation['read']['anchors'];
  readonly ocr: LeaseObservation['read']['ocr'];
  readonly frameRef?: { readonly sha256: string; readonly width: number; readonly height: number };
  readonly expiresInMs: number;
};

export type CrossPlaneInput =
  | {
      readonly kind: 'tap';
      readonly point: { readonly x: number; readonly y: number };
      readonly options?: InputOptions;
    }
  | { readonly kind: 'key'; readonly keys: readonly string[]; readonly options?: InputOptions }
  | {
      readonly kind: 'drag';
      readonly from: { readonly x: number; readonly y: number };
      readonly to: { readonly x: number; readonly y: number };
      readonly options?: DragOptions;
    };

export type CrossPlaneDispatchRequest = {
  readonly leaseId: string;
  readonly observation: string | ObservationRef;
  readonly action: CrossPlaneInput;
  /** Digest of the exact planned parameters; changed digest invalidates grants. */
  readonly actionDigest?: string;
  readonly sideEffect?: 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
  readonly reason?: string;
  readonly expectedPost?: readonly Assertion[];
  readonly timeoutMs?: number;
  readonly stepId?: string;
  readonly signal?: AbortSignal;
};

export type CrossPlaneDispatchResult = {
  readonly ok: boolean;
  readonly verified: boolean;
  readonly dispatched: boolean;
  readonly classification: FailureClassification | 'stale' | 'effect_changed';
  readonly plan: RecoveryPlan;
  readonly leaseId: string;
  readonly observation?: ObservationRef;
  readonly input?: InputDispatchResult;
  readonly verdict?: FreshAssertionVerdict;
  readonly reason?: string;
  readonly dispatchCount: number;
};

export type CrossPlaneToolResult =
  | ({ readonly kind: 'discoverTargets' } & TargetDiscoveryView)
  | ({ readonly kind: 'acquireWindow' } & LeaseAcquisition)
  | ({ readonly kind: 'observe' } & ObserveResult)
  | ({ readonly kind: 'switchWindow' } & LeaseAcquisition)
  | { readonly kind: 'releaseWindow'; readonly leaseId: string; readonly released: boolean };

export type CrossPlaneTools = {
  discoverTargets(intent: Intent, signal?: AbortSignal): Promise<TargetDiscoveryView>;
  acquireWindow(
    request: { targetId: string; mode: LeaseMode },
    signal?: AbortSignal,
  ): Promise<LeaseAcquisition>;
  observe(
    request: { leaseId: string; actionDigest?: string },
    signal?: AbortSignal,
  ): Promise<ObserveResult>;
  switchWindow(
    request: { leaseId: string; targetId: string; mode: LeaseMode },
    signal?: AbortSignal,
  ): Promise<LeaseAcquisition>;
  releaseWindow(
    request: { leaseId: string },
    signal?: AbortSignal,
  ): Promise<{ leaseId: string; released: boolean }>;
  /** Internal only: an approved local assertion must not publish a model observation. */
  captureForVerification(leaseId: string, signal: AbortSignal): Promise<Frame>;
  dispatch(request: CrossPlaneDispatchRequest): Promise<CrossPlaneDispatchResult>;
  execute(raw: unknown, signal?: AbortSignal): Promise<CrossPlaneToolResult>;
  releaseAll(): Promise<number>;
};

export type BoundGuiWindow = {
  readonly identity: GuiWindowIdentity;
  readonly binding: WindowBinding;
};

export type ComposedRun = LoopPorts & {
  readonly runId: string;
  readonly owner: Owner;
  readonly config: RunConfig;
  readonly signal: AbortSignal;
  readonly context: RunContext;
  readonly coordinator: DesktopCoordinator;
  readonly host: HostPort | undefined;
  readonly ledger: AttemptLedger;
  readonly targets: TargetDiscovery;
  readonly tools: CrossPlaneTools;
  /** Main-process GUI continuity only; never part of a tool result. */
  guiWindowForLease(leaseId: string): BoundGuiWindow | undefined;
  readonly attachWindow?: WindowAttachPort;
  readonly tracePath: string;
  readonly dataRoot: string;
  readonly device: () => DevicePort;
  readonly deviceStarts: number;
  readonly disposed: boolean;
  dispose(): Promise<void>;
};

const NULL_RECOGNIZER: Recognizer = {
  async recognize(
    _request: RecognitionRequest,
    _image: unknown,
    signal?: AbortSignal,
  ): Promise<RecognitionResult> {
    if (signal?.aborted === true) throw signal.reason;
    return { kind: 'ocr', hit: false, candidates: [] } as RecognitionResult;
  },
};

function noopEvents(): EventSink {
  return { emit: () => undefined };
}

function defaultDataRoot(): string {
  const env = process.env.CAPYAGENT_DATA_ROOT?.trim();
  if (env !== undefined && env.length > 0) return resolve(env);
  const base =
    process.platform === 'win32'
      ? (process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'))
      : (process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'));
  return join(base, 'CapyAgent', 'data');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function parseIso(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function defaultScope(args: {
  readonly config: RunConfig;
  readonly workspaceRoot?: string;
  readonly allowedRoots?: readonly string[];
}): Scope {
  const roots = args.allowedRoots ?? (args.workspaceRoot === undefined ? [] : [args.workspaceRoot]);
  return defaultScopeForRoots(roots, args.config.rev);
}

type LeaseRuntime = {
  readonly leaseId: string;
  readonly lease: WindowLease;
  readonly targetId?: string;
  readonly binding: WindowBinding;
  readonly windowKey: WindowKey;
  readonly guiIdentity?: GuiWindowIdentity;
  readonly device: DevicePort;
  readonly recognizer: Recognizer;
  readonly observer: AppObserver;
  readonly assertions: LoopPorts['assertions'];
  readonly frames: FrameStore;
  readonly envDigest: string;
  probe?: PortProbeOutcome;
  summary: string;
};

export async function composeRun(
  config: RunConfig,
  owner: Owner,
  signal: AbortSignal,
  options: ComposeRunOptions = {},
): Promise<ComposedRun> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new CapyAgentError(ERROR.DEVICE_CANCELLED, 'run cancelled before composition');
  }
  const clock: Clock = options.clock ?? { now: () => Date.now() };
  const runId = options.runId ?? owner.runId;
  const dataRoot = resolve(options.dataRoot ?? defaultDataRoot());
  const events = options.events ?? noopEvents();
  const workspaceRoot = options.workspaceRoot;
  const allowedRoots = options.allowedRoots ?? (workspaceRoot === undefined ? [] : [workspaceRoot]);
  const scope =
    options.scope ??
    defaultScope({
      config,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      allowedRoots,
    });
  const scopeRev = scope.rev;

  const coordinator = options.coordinator ?? new DesktopCoordinator();
  const context = new RunContext({
    runId,
    mode: options.mode ?? 'work',
    owner,
    scopeRev,
    coordinator,
  });

  let deviceStarted = 0;
  let createdDevice: DevicePort | undefined;
  const getDevice = (): DevicePort => {
    if (createdDevice === undefined) {
      const factory = options.deviceFactory;
      if (factory === undefined) {
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          'no window device factory was wired into this run',
          { detail: 'device_not_wired' },
        );
      }
      createdDevice = factory();
      deviceStarted += 1;
    }
    return createdDevice;
  };
  const lazyDevice = new Proxy({} as DevicePort, {
    get(_target, property) {
      if (property === 'cancel') {
        return (reason: Parameters<DevicePort['cancel']>[0]): void => {
          if (createdDevice !== undefined) createdDevice.cancel(reason);
        };
      }
      const device = getDevice();
      const value = Reflect.get(device as object, property, device);
      return typeof value === 'function' ? value.bind(device) : value;
    },
  });

  const baseRecognizer = options.recognizer ?? NULL_RECOGNIZER;
  const recognizerFor = (leaseId: string): Recognizer => {
    if (options.recognizerFactory !== undefined) return options.recognizerFactory(leaseId);
    return baseRecognizer;
  };

  const authorization: LoopPorts['authorization'] =
    options.authorization ??
    new EffectAuthorizationGate({
      mode: config.permissionMode,
      scope,
      rules: new EffectRuleStore({
        rules: config.rules.map((rule) => ({ ...rule, argv: [...rule.argv] })),
      }),
      clock,
      ...(options.unattended === undefined ? {} : { unattended: options.unattended }),
      ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
      ...(options.legacyConfirm === undefined ? {} : { legacyConfirm: options.legacyConfirm }),
      ...(options.recheck === undefined ? {} : { recheck: options.recheck }),
      ...(options.promptTimeoutMs === undefined
        ? {}
        : { promptTimeoutMs: options.promptTimeoutMs }),
      ...(options.approvalTtlMs === undefined ? {} : { approvalTtlMs: options.approvalTtlMs }),
      onPrompt: (prompt) => {
        events.emit({
          type: 'authorization.required',
          runId,
          stepId: prompt.parent?.stepId ?? 'target',
          state: 'AwaitingAuthorization',
          timestamp: iso(clock.now()),
          authId: prompt.authId,
          actionDigest: prompt.effectId,
          sideEffect: prompt.risk,
          prompt,
        });
      },
    });

  const frameMaxAgeMs = options.frameMaxAgeMs ?? FRAME_OBSERVATION_TTL_MS;
  const ledgerWriter = new AssertionLedgerWriter(clock);
  const baseFrames = options.baseFrames ?? new FileFrameStore(join(dataRoot, 'frames', runId));
  const framesForLease =
    options.frames ??
    ((leaseId: string): FrameStore => new FileFrameStore(join(dataRoot, 'frames', runId, leaseId)));

  const trace =
    options.trace ?? (await FileTraceSink.open(join(dataRoot, 'traces', runId, 'trace.jsonl')));
  const checkpoints = options.checkpoints ?? new FileCheckpointStore(dataRoot);
  const ledger =
    options.ledger ??
    (await AttemptLedgerClass.open({
      runDir: join(dataRoot, 'runs', runId),
      clock,
      runId,
    }));

  const targets =
    options.targets ??
    createTargetDiscovery({
      device: lazyDevice,
      ...(options.host === undefined ? {} : { host: options.host }),
      ...(options.windows === undefined ? {} : { windows: options.windows }),
      ...(options.processes === undefined ? {} : { processes: options.processes }),
      ...(options.shortcuts === undefined ? {} : { shortcuts: options.shortcuts }),
      ...(options.windowDetails === undefined ? {} : { windowDetails: options.windowDetails }),
      ...(options.retainGuiWindowIdentity ? { retainGuiWindowIdentity: true } : {}),
      ...(options.gameProfileRef === undefined ? {} : { gameProfileRef: options.gameProfileRef }),
      ...(options.allowedExecutables === undefined
        ? {}
        : { allowedExecutables: options.allowedExecutables }),
      ...(options.targetTtlMs === undefined ? {} : { targetTtlMs: options.targetTtlMs }),
      clock,
    });

  const assertions =
    options.assertions ??
    createAssertionEvaluator({
      recognizer: baseRecognizer,
      clock,
      maxFrameAgeMs: frameMaxAgeMs,
    });

  const probe: RuntimeProbe = options.probe ?? {
    run: async () => {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'a lease-bound probe is required before window-mode execution',
        { detail: 'probe_not_wired' },
      );
    },
  };

  const runtimes = new Map<string, LeaseRuntime>();
  let activeLeaseId: string | undefined;
  const recovery = new RecoveryTracker();
  let disposed = false;

  const targetRefOf = (
    candidateId: string,
    resolution?: TargetResolution,
  ): TargetRef | undefined => {
    const stored = targets.getTarget(candidateId);
    if (stored === undefined) return undefined;
    const candidate = stored.candidate;
    const launchEffect =
      resolution?.selected?.id === candidateId ? resolution.launchEffect : undefined;
    return {
      targetId: candidate.id,
      kind: candidate.kind,
      label: candidate.title ?? candidate.processName ?? candidate.executable ?? candidate.id,
      authorized: candidate.authorized,
      ...(candidate.source === undefined ? {} : { source: candidate.source }),
      ...(launchEffect === undefined ? {} : { launchEffect }),
      expiresAt: iso(stored.expiresAtMs),
    };
  };

  const discoverTargets = async (
    intent: Intent,
    callSignal: AbortSignal = signal,
  ): Promise<TargetDiscoveryView> => {
    const resolution = await targets.discoverTargets(intent, callSignal);
    const refs: TargetRef[] = [];
    for (const candidate of resolution.candidates) {
      const ref = targetRefOf(candidate.id, resolution);
      if (ref !== undefined) refs.push(ref);
    }
    return {
      status: resolution.status,
      targets: refs,
      ...(resolution.selected === undefined ? {} : { selectedTargetId: resolution.selected.id }),
      ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
      ...(resolution.selectionReason === undefined
        ? {}
        : { selectionReason: resolution.selectionReason }),
    };
  };

  const buildLaunchEffect = (info: LaunchAuthorizationInfo, nowMs: number): Effect => {
    return effectSchema.parse({
      id: `eff-${runId}-target-${info.digest.slice(0, 16)}`,
      runId,
      agentId: owner.agentId,
      stepId: `target-${info.targetId}`,
      kind: 'launchApp',
      resource: info.executable,
      normalizedArgsHash: info.digest,
      scopeRev,
      risk: 'dangerous',
      expiresAt: iso(nowMs + MAX_APPROVAL_TTL_MS),
      ...(workspaceRoot === undefined ? {} : { workspace: workspaceRoot }),
      exeRealPath: info.executable,
      ...(info.exeHash === undefined ? {} : { exeHash: info.exeHash }),
      argv: [...info.args],
      ...(info.cwd === undefined ? {} : { cwdRealPath: info.cwd }),
      toolVersion: CAPYAGENT_TOOL_VERSION,
      intent: info.reason,
      target: info.executable,
      reversible: false,
    });
  };

  const liveLaunchDigest = (targetId: string): string | undefined => {
    const stored = targets.getTarget(targetId);
    if (stored?.launch === undefined) return undefined;
    return stableDigest({
      executable: stored.launch.executable,
      args: [...stored.launch.args],
      cwd: stored.launch.cwd ?? null,
    });
  };

  const approveLaunch = async (
    info: LaunchAuthorizationInfo,
    callSignal: AbortSignal,
  ): Promise<boolean | (() => void)> => {
    const nowMs = clock.now();
    const effect = buildLaunchEffect(info, nowMs);
    const decision =
      typeof authorization.authorizeEffect === 'function'
        ? await authorization.authorizeEffect(effect, callSignal)
        : await authorization.request({
            runId,
            stepId: `target-${info.targetId}`,
            actionDigest: info.digest,
            sideEffect: 'dangerous',
          });
    if (!decision.granted) return false;
    if (options.foregroundOnly) {
      const { grantId } = decision;
      if (!grantId || !info.exeHash || !authorization.consumeEffect) return false;
      const consume = authorization.consumeEffect.bind(authorization);
      return () => {
        callSignal.throwIfAborted();
        if (
          clock.now() >= Date.parse(effect.expiresAt) ||
          liveLaunchDigest(info.targetId) !== info.digest
        ) {
          throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '启动项已变更或授权已过期');
        }
        consume(grantId, effect);
      };
    }
    // Revalidate after the approval wait: if the target/effect changed, burn the
    // old grant and refuse to dispatch the old effect.
    const liveDigest = liveLaunchDigest(info.targetId);
    if (liveDigest === undefined || liveDigest !== info.digest) {
      if (decision.grantId !== undefined && typeof authorization.consumeEffect === 'function') {
        try {
          authorization.consumeEffect(decision.grantId, effect);
        } catch {
          // Already revoked/stale; either way the old grant cannot dispatch.
        }
      }
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'launch effect changed or expired while waiting for approval',
        { detail: 'effect_changed' },
      );
    }
    if (decision.grantId !== undefined && typeof authorization.consumeEffect === 'function') {
      authorization.consumeEffect(decision.grantId, effect);
    }
    return true;
  };

  const envDigestOf = (binding: WindowBinding, key: WindowKey): string =>
    stableDigest({
      bindingId: binding.bindingId,
      hwndHex: binding.hwndHex.toLowerCase(),
      pid: binding.pid,
      processStartedAt: binding.processStartedAt ?? null,
      generation: key.generation,
      desktopId: key.desktopId,
      accountScope: key.accountScope,
      clientArea: binding.clientArea,
    });

  const createRuntime = (args: {
    readonly lease: WindowLease;
    readonly binding: WindowBinding;
    readonly windowKey: WindowKey;
    readonly guiIdentity?: GuiWindowIdentity;
    readonly targetId?: string;
    readonly summary: string;
  }): LeaseRuntime => {
    const recognizer = recognizerFor(args.lease.leaseId);
    const observer = new AppObserver({
      recognizer,
      ledger: ledgerWriter,
      context,
      clock,
      frameMaxAgeMs,
    });
    const evaluator = createAssertionEvaluator({
      recognizer,
      clock,
      maxFrameAgeMs: frameMaxAgeMs,
    });
    const runtime: LeaseRuntime = {
      leaseId: args.lease.leaseId,
      lease: args.lease,
      ...(args.targetId === undefined ? {} : { targetId: args.targetId }),
      binding: args.binding,
      windowKey: args.windowKey,
      ...(args.guiIdentity === undefined ? {} : { guiIdentity: args.guiIdentity }),
      device: getDevice(),
      recognizer,
      observer,
      assertions: evaluator,
      frames: framesForLease(args.lease.leaseId),
      envDigest: envDigestOf(args.binding, args.windowKey),
      summary: args.summary,
    };
    context.bindLease(args.lease, args.binding, {
      ...(args.targetId === undefined ? {} : { targetId: args.targetId }),
      envDigest: runtime.envDigest,
    });
    runtimes.set(args.lease.leaseId, runtime);
    activeLeaseId = args.lease.leaseId;
    return runtime;
  };

  const acquireWindowInternal = async (
    request: { targetId: string; mode: LeaseMode },
    callSignal: AbortSignal,
  ): Promise<{ result: LeaseAcquisition; runtime: LeaseRuntime; probe?: PortProbeOutcome }> => {
    const stored = targets.getTarget(request.targetId);
    if (stored === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'target id is unknown or expired');
    }
    const acquired = await targets.acquire(
      request.targetId,
      {
        ...(options.host === undefined ? {} : { host: options.host }),
        confirmLaunch: (info) => approveLaunch(info, callSignal),
        clock,
      },
      callSignal,
    );
    const leaseResult = await coordinator.acquire(
      owner,
      acquired.windowKey,
      request.mode,
      callSignal,
      { scopeRev },
    );
    if (!leaseResult.ok) {
      throw new CapyAgentError(
        leaseResult.code === 'denied'
          ? ERROR.AUTHORIZATION_REQUIRED
          : ERROR.DEVICE_BINDING_MISMATCH,
        `window lease refused (${leaseResult.code})`,
        { detail: `lease_${leaseResult.code}` },
      );
    }
    const summary = `bound ${acquired.candidate.title ?? acquired.candidate.processName ?? acquired.candidate.id} (lease ${leaseResult.lease.leaseId})`;
    const runtime = createRuntime({
      lease: leaseResult.lease,
      binding: acquired.binding,
      windowKey: acquired.windowKey,
      ...(acquired.guiIdentity === undefined ? {} : { guiIdentity: acquired.guiIdentity }),
      targetId: request.targetId,
      summary,
    });
    if (options.probeFor !== undefined) {
      try {
        const outcome = await options.probeFor({
          device: runtime.device,
          binding: acquired.binding,
          windowKey: acquired.windowKey,
          gameProfileRef: options.gameProfileRef ?? {
            id: 'runtime-target',
            version: '0.0.0',
            contentHash: '0'.repeat(64),
          },
          signal: callSignal,
          nowIso: iso(clock.now()),
        });
        if (outcome !== undefined) runtime.probe = outcome;
      } catch (error) {
        runtimes.delete(leaseResult.lease.leaseId);
        context.detachBinding({ leaseId: leaseResult.lease.leaseId });
        if (activeLeaseId === leaseResult.lease.leaseId) activeLeaseId = undefined;
        await coordinator.release(owner, leaseResult.lease.leaseId).catch(() => false);
        throw error;
      }
    }
    const leaseRef = context.leaseRefOf(leaseResult.lease.leaseId, {
      targetId: request.targetId,
      label: stored.candidate.title ?? stored.candidate.processName ?? request.targetId,
    });
    if (leaseRef === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'lease reference vanished');
    }
    return {
      result: {
        lease: leaseRef,
        launched: acquired.launched,
        summary,
        leaseId: leaseRef.leaseId,
      },
      runtime,
      ...(runtime.probe === undefined ? {} : { probe: runtime.probe }),
    };
  };

  const acquireWindow = async (
    request: { targetId: string; mode: LeaseMode },
    callSignal: AbortSignal = signal,
  ): Promise<LeaseAcquisition> => {
    const { result } = await acquireWindowInternal(request, callSignal);
    return result;
  };

  const capture = async (runtime: LeaseRuntime, callSignal: AbortSignal) => {
    options.assertActiveBinding?.(runtime.binding);
    const frame = await runtime.device.screenshot({ signal: callSignal });
    options.assertActiveBinding?.(runtime.binding);
    return frame;
  };

  const readLeaseFrame = async (leaseId: string, callSignal: AbortSignal) => {
    const runtime = runtimes.get(leaseId);
    if (runtime === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'unknown or released lease', {
        detail: 'stale_lease',
      });
    }
    const valid = await coordinator.validate(owner, leaseId, runtime.windowKey, { scopeRev });
    callSignal.throwIfAborted();
    if (activeLeaseId !== leaseId || runtimes.get(leaseId) !== runtime) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'lease is not bound to the active device; switch to it explicitly first',
        { detail: 'lease_not_active' },
      );
    }
    if (!valid.ok) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `lease validation failed (${valid.code})`,
        { detail: 'stale_lease' },
      );
    }
    return { runtime, frame: await capture(runtime, callSignal) };
  };

  const observe = async (
    request: { leaseId: string; actionDigest?: string },
    callSignal: AbortSignal = signal,
  ): Promise<ObserveResult> => {
    const { runtime, frame } = await readLeaseFrame(request.leaseId, callSignal);
    const ledger = ledgerWriter.snapshot();
    const observed = await runtime.observer.observeLease({
      leaseId: request.leaseId,
      frame,
      ledger,
      signal: callSignal,
      ...(request.actionDigest === undefined ? {} : { actionDigest: request.actionDigest }),
      ...(runtime.targetId === undefined ? {} : { targetId: runtime.targetId }),
    });
    const frameRef = await runtime.frames.put(frame);
    const expiresAt = parseIso(observed.ref.expiresAt) ?? clock.now();
    options.onObservedFrame?.(frameRef.sha256, frame.data, async () => {
      const live = await coordinator.validate(owner, request.leaseId, runtime.windowKey, {
        scopeRev,
      });
      if (
        !live.ok ||
        activeLeaseId !== request.leaseId ||
        runtimes.get(request.leaseId) !== runtime ||
        signal.aborted ||
        clock.now() >= expiresAt
      )
        return false;
      options.assertActiveBinding?.(runtime.binding);
      return true;
    });
    return {
      leaseId: request.leaseId,
      observation: observed.ref,
      summary: observed.observation.summary,
      anchors: observed.read.anchors,
      ocr: observed.read.ocr,
      frameRef:
        options.foregroundOnly || options.onObservedFrame !== undefined
          ? frameRef
          : { sha256: frameRef.sha256, width: frameRef.width, height: frameRef.height },
      expiresInMs: Math.max(0, expiresAt - clock.now()),
    };
  };

  const switchWindow = async (
    request: { leaseId: string; targetId: string; mode: LeaseMode },
    callSignal: AbortSignal = signal,
  ): Promise<LeaseAcquisition> => {
    const runtime = runtimes.get(request.leaseId);
    if (runtime === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'unknown or released lease', {
        detail: 'stale_lease',
      });
    }
    const stored = targets.getTarget(request.targetId);
    if (stored === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'target id is unknown or expired');
    }
    if (stored.candidate.kind !== 'window' || stored.windowKey === undefined) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'switchWindow only accepts an already running window target',
        { detail: 'target_not_claimed' },
      );
    }
    const switched = await coordinator.switch(
      owner,
      request.leaseId,
      stored.windowKey,
      request.mode,
      callSignal,
      { scopeRev },
    );
    if (!switched.ok) {
      throw new CapyAgentError(
        switched.code === 'denied'
          ? ERROR.AUTHORIZATION_REQUIRED
          : switched.code === 'cancelled'
            ? ERROR.DEVICE_CANCELLED
            : ERROR.DEVICE_BINDING_MISMATCH,
        `window switch refused (${switched.code}); previous lease remains unchanged`,
        { detail: `switch_${switched.code}` },
      );
    }
    let claimed: TargetWindowClaim;
    try {
      claimed = await targets.claimTarget(request.targetId, callSignal);
    } catch (error) {
      // The switch already replaced the lease; release it rather than leave a ghost.
      await coordinator.release(owner, switched.lease.leaseId).catch(() => false);
      throw error;
    }
    // Drop the old lease runtime so no old observation/device/probe can be reused.
    runtimes.delete(request.leaseId);
    context.detachBinding({ leaseId: request.leaseId });
    if (activeLeaseId === request.leaseId) activeLeaseId = undefined;
    const summary = `switched to ${stored.candidate.title ?? stored.candidate.processName ?? request.targetId} (lease ${switched.lease.leaseId})`;
    const next = createRuntime({
      lease: switched.lease,
      binding: claimed.binding,
      windowKey: claimed.windowKey,
      ...(claimed.guiIdentity === undefined ? {} : { guiIdentity: claimed.guiIdentity }),
      targetId: request.targetId,
      summary,
    });
    const leaseRef = context.leaseRefOf(switched.lease.leaseId, {
      targetId: request.targetId,
      label: stored.candidate.title ?? stored.candidate.processName ?? request.targetId,
    });
    if (leaseRef === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'lease reference vanished');
    }
    void next;
    return { lease: leaseRef, launched: false, summary, leaseId: leaseRef.leaseId };
  };

  const releaseWindow = async (
    request: { leaseId: string },
    _callSignal: AbortSignal = signal,
  ): Promise<{ leaseId: string; released: boolean }> => {
    const runtime = runtimes.get(request.leaseId);
    const released = await coordinator.release(owner, request.leaseId);
    if (released) {
      runtimes.delete(request.leaseId);
      context.detachBinding({ leaseId: request.leaseId });
      if (activeLeaseId === request.leaseId) activeLeaseId = undefined;
    }
    void runtime;
    return { leaseId: request.leaseId, released };
  };

  const releaseAll = async (): Promise<number> => {
    for (const leaseId of [...runtimes.keys()]) {
      runtimes.delete(leaseId);
      context.detachBinding({ leaseId });
    }
    activeLeaseId = undefined;
    const released = await coordinator.releaseOwner(owner).catch(() => 0);
    return released;
  };

  const dispatch = async (
    request: CrossPlaneDispatchRequest,
  ): Promise<CrossPlaneDispatchResult> => {
    const callSignal = request.signal ?? signal;
    const runtime = runtimes.get(request.leaseId);
    const baseResult: { leaseId: string; dispatchCount: number } = {
      leaseId: request.leaseId,
      dispatchCount: 0,
    };
    if (runtime === undefined) {
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'stale',
        plan: { kind: 'stop', classification: 'cancelled', reason: 'unknown or released lease' },
        reason: 'unknown or released lease',
      };
    }
    if (activeLeaseId !== request.leaseId) {
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'stale',
        plan: { kind: 'stop', classification: 'cancelled', reason: 'lease is not active' },
        reason: 'lease is not active; switch to it explicitly before dispatch',
      };
    }
    if (runtime.lease.mode !== 'write') {
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'denied',
        plan: {
          kind: 'stop',
          classification: 'denied',
          reason: 'read lease cannot dispatch input',
        },
        reason: 'read lease cannot dispatch input',
      };
    }
    options.assertActiveBinding?.(runtime.binding);
    const observationId =
      typeof request.observation === 'string'
        ? request.observation
        : request.observation.observationId;
    const existingObservation = context.observationById(observationId);
    if (existingObservation === undefined) {
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'stale',
        plan: {
          kind: 'stop',
          classification: 'cancelled',
          reason: 'observation is unknown or evicted',
        },
        reason: 'observation is unknown or evicted',
      };
    }
    const actionDigest =
      request.actionDigest ??
      stableDigest({
        kind: request.action.kind,
        action: request.action,
      });
    // If the observation already carries a planned action, a changed parameter
    // digest invalidates the old plan/grant; never dispatch the old effect.
    const previousPlan = context.observationActionDigest(observationId);
    if (previousPlan !== undefined && previousPlan !== actionDigest) {
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'effect_changed',
        plan: {
          kind: 'stop',
          classification: 'denied',
          reason: 'planned effect parameters changed after observation',
        },
        reason: 'planned effect parameters changed after observation',
        observation: context.observationRefOf(existingObservation),
      };
    }
    if (previousPlan === undefined) {
      context.setObservationActionDigest(observationId, actionDigest);
    }
    const actionKind =
      request.action.kind === 'tap' ? 'tap' : request.action.kind === 'key' ? 'key' : 'drag';
    const risk = request.sideEffect ?? 'reversible';
    const nowMs = clock.now();
    const effect = effectSchema.parse({
      id: `eff-${runId}-${request.stepId ?? 'cross'}-${actionDigest.slice(0, 16)}`,
      runId,
      agentId: owner.agentId,
      stepId: request.stepId ?? `cross-${actionDigest.slice(0, 8)}`,
      kind: actionKind,
      resource:
        request.action.kind === 'key'
          ? `keys:${request.action.keys.join('+')}`
          : request.action.kind === 'tap'
            ? `point:${request.action.point.x},${request.action.point.y}`
            : `drag:${request.action.from.x},${request.action.from.y}->${request.action.to.x},${request.action.to.y}`,
      normalizedArgsHash: actionDigest,
      scopeRev,
      leaseGeneration: runtime.windowKey.generation,
      risk,
      expiresAt: iso(nowMs + MAX_APPROVAL_TTL_MS),
      ...(workspaceRoot === undefined ? {} : { workspace: workspaceRoot }),
      toolVersion: CAPYAGENT_TOOL_VERSION,
      intent: request.reason ?? `cross-plane ${actionKind}`,
      target: options.foregroundOnly
        ? `${runtime.binding.title} · ${runtime.binding.hwndHex} · ${runtime.binding.pid}`
        : actionKind,
      ...(options.foregroundOnly ? { preview: JSON.stringify(request.action) } : {}),
      reversible: risk === 'readOnly' || risk === 'reversible',
      requiresForeground: true,
    });
    if (signal.aborted || callSignal.aborted) {
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'cancelled',
        plan: { kind: 'stop', classification: 'cancelled', reason: 'run cancelled' },
        reason: 'run cancelled',
      };
    }
    const decision =
      typeof authorization.authorizeEffect === 'function'
        ? await authorization.authorizeEffect(effect, callSignal)
        : await authorization.request({
            runId,
            stepId: effect.stepId,
            actionDigest,
            sideEffect: risk,
          });
    if (!decision.granted) {
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'denied',
        plan: classifyRecovery({ classification: 'denied', detail: decision.reason ?? 'denied' }),
        reason: decision.reason ?? 'authorization denied',
      };
    }
    const burnGrant = (): void => {
      if (decision.grantId !== undefined && typeof authorization.consumeEffect === 'function') {
        try {
          authorization.consumeEffect(decision.grantId, effect);
        } catch {
          // grant already invalid; either way it cannot dispatch
        }
      }
    };
    // Revalidate lease + re-fetch frame after the approval/reasoning wait.
    const leaseCheck = await coordinator.validate(owner, request.leaseId, runtime.windowKey, {
      scopeRev,
    });
    if (!leaseCheck.ok) {
      burnGrant();
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'effect_changed',
        plan: {
          kind: 'stop',
          classification: 'cancelled',
          reason: `lease invalid (${leaseCheck.code})`,
        },
        reason: `lease invalid (${leaseCheck.code})`,
      };
    }
    let freshFrame: Frame;
    try {
      freshFrame = await capture(runtime, callSignal);
    } catch (error) {
      burnGrant();
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'stale',
        plan: { kind: 'stop', classification: 'cancelled', reason: 'could not refresh frame' },
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (
      (options.foregroundOnly || runtime.recognizer === NULL_RECOGNIZER) &&
      existingObservation.evidence?.frameSha256 !== freshFrame.contentHash
    ) {
      burnGrant();
      const reason = '授权后窗口画面已变更，请重新观察';
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'stale',
        plan: { kind: 'stop', classification: 'cancelled', reason },
        reason,
      };
    }
    const refreshed: LeaseRefreshResult = await runtime.observer.refreshLease({
      previous: observationId,
      leaseId: request.leaseId,
      frame: freshFrame,
      ledger: ledgerWriter.snapshot(),
      signal: callSignal,
      actionDigest,
      ...(runtime.targetId === undefined ? {} : { targetId: runtime.targetId }),
    });
    if (!refreshed.revalidation.ok) {
      burnGrant();
      const status = refreshed.revalidation.status;
      const classification: FailureClassification =
        status === 'owner_mismatch' || status === 'lease_stale' || status === 'scope_changed'
          ? 'denied'
          : 'semantically_invalid';
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: status === 'effect_changed' ? 'effect_changed' : classification,
        plan:
          status === 'effect_changed'
            ? { kind: 'stop', classification: 'denied', reason: refreshed.revalidation.reason }
            : recovery.plan(request.leaseId, {
                classification,
                detail: `${status}: ${refreshed.revalidation.reason}`,
              }),
        reason: refreshed.revalidation.reason,
      };
    }
    const currentObservation = refreshed.revalidation.ref;
    if (
      !options.foregroundOnly &&
      decision.grantId !== undefined &&
      typeof authorization.consumeEffect === 'function'
    ) {
      try {
        authorization.consumeEffect(decision.grantId, effect);
      } catch (error) {
        return {
          ...baseResult,
          ok: false,
          verified: false,
          dispatched: false,
          classification: 'denied',
          plan: classifyRecovery({
            classification: 'denied',
            detail: error instanceof Error ? error.message : 'grant consumed',
          }),
          reason: error instanceof Error ? error.message : 'grant consumed',
          observation: currentObservation,
        };
      }
    }
    // Dispatch exactly once; the InputDispatchResult distinguishes sent/not_sent/unknown.
    const actionWithSignal: DragOptions = {
      ...request.action.options,
      mode: options.foregroundOnly
        ? 'foreground'
        : (request.action.options?.mode ?? 'post_message'),
      signal: callSignal,
    };
    const send = () => {
      options.assertActiveBinding?.(runtime.binding);
      if (options.foregroundOnly) {
        callSignal.throwIfAborted();
        if (
          !decision.grantId ||
          !authorization.consumeEffect ||
          clock.now() >= Date.parse(currentObservation.expiresAt)
        )
          throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '缺少一次性输入授权或画面已过期');
        authorization.consumeEffect(decision.grantId, effect);
      }
      const action = request.action;
      if (action.kind === 'tap') return runtime.device.click(action.point, actionWithSignal);
      if (action.kind === 'key') return runtime.device.key([...action.keys], actionWithSignal);
      return runtime.device.drag(action.from, action.to, actionWithSignal);
    };
    let input: InputDispatchResult;
    try {
      if (options.foregroundOnly) {
        const guarded = await coordinator.withForeground(
          { owner, leaseId: request.leaseId, windowKey: runtime.windowKey, signal: callSignal },
          send,
        );
        if (!guarded.ok)
          return {
            ...baseResult,
            ok: false,
            verified: false,
            dispatched: false,
            classification: 'stale',
            reason: '目标已失焦或租约失效',
            plan: { kind: 'stop', classification: 'denied', reason: guarded.code },
          };
        input = guarded.value;
      } else input = await send();
    } catch (error) {
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: false,
        classification: 'unknown',
        plan: recovery.plan(request.leaseId, {
          classification: 'unknown',
          detail: error instanceof Error ? error.message : 'dispatch threw',
        }),
        reason: error instanceof Error ? error.message : String(error),
        observation: currentObservation,
      };
    }
    const dispatched = input.dispatched;
    baseResult.dispatchCount = dispatched ? 1 : 0;
    if (input.outcome === 'not_sent') {
      const provable = input.dispatched === false;
      const plan = recovery.plan(request.leaseId, {
        classification: 'not_sent',
        detail: input.errorCode ?? 'not sent',
        provablyNotDispatched: provable,
      });
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched,
        classification: 'not_sent',
        input,
        plan,
        reason: input.errorCode ?? 'input was not sent',
        observation: currentObservation,
      };
    }
    if (input.outcome === 'unknown') {
      const plan = recovery.plan(request.leaseId, {
        classification: 'unknown',
        detail: input.errorCode ?? 'unknown outcome',
      });
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched,
        classification: 'unknown',
        input,
        plan,
        reason: input.errorCode ?? 'input outcome unknown',
        observation: currentObservation,
      };
    }
    // Sent: verify postconditions if declared. Without evidence, completion is not verified.
    let verdict: FreshAssertionVerdict | undefined;
    const expectedPost = request.expectedPost ?? [];
    if (expectedPost.length > 0) {
      let afterFrame: Frame | undefined;
      try {
        afterFrame = await capture(runtime, callSignal);
      } catch (error) {
        const plan = recovery.plan(request.leaseId, {
          classification: 'sent',
          detail: `postcondition frame unavailable: ${error instanceof Error ? error.message : String(error)}`,
          postconditionChecked: false,
        });
        return {
          ...baseResult,
          ok: false,
          verified: false,
          dispatched: true,
          classification: 'sent',
          input,
          plan,
          reason: 'postcondition frame unavailable',
          observation: currentObservation,
        };
      }
      const afterRef = await runtime.frames.put(afterFrame).catch(() => undefined);
      void afterRef;
      try {
        verdict = await evaluateFreshAssertions({
          evaluator: runtime.assertions,
          assertions: expectedPost,
          frame: afterFrame,
          nowMs: clock.now(),
          timeoutMs: request.timeoutMs ?? 2_000,
          signal: callSignal,
          maxFrameAgeMs: frameMaxAgeMs,
        });
      } catch (error) {
        verdict = {
          passed: false,
          results: [],
          stale: true,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      const assertionObservation = context.recordObservation({
        kind: 'assertion',
        label: `post:${actionKind}`,
        summary: `postcondition ${verdict.passed ? 'passed' : 'failed'} (${verdict.stale ? 'stale' : 'evaluated'})`,
        capturedAt: afterFrame.capturedAt,
        ttlMs: FRAME_OBSERVATION_TTL_MS,
        evidence: { frameSha256: afterFrame.contentHash },
        data: {
          passed: verdict.passed,
          stale: verdict.stale,
          results: verdict.stale ? [] : verdict.results,
          actionDigest,
        },
        metadata: {
          owner,
          leaseId: request.leaseId,
          ...(runtime.targetId === undefined ? {} : { targetId: runtime.targetId }),
          scopeRev,
          generation: runtime.windowKey.generation,
          evidenceHash: afterFrame.contentHash,
          envDigest: runtime.envDigest,
          actionDigest,
        },
      });
      void assertionObservation;
      if (verdict.stale) {
        const plan = recovery.plan(request.leaseId, {
          classification: 'sent',
          detail: verdict.reason,
          postconditionChecked: false,
        });
        return {
          ...baseResult,
          ok: false,
          verified: false,
          dispatched: true,
          classification: 'sent',
          input,
          verdict,
          plan,
          reason: verdict.reason,
          observation: currentObservation,
        };
      }
      if (verdict.passed) {
        recovery.clearPending();
        return {
          ...baseResult,
          ok: true,
          verified: true,
          dispatched: true,
          classification: 'verified',
          input,
          verdict,
          plan: { kind: 'done' },
          observation: currentObservation,
        };
      }
      const plan = recovery.plan(request.leaseId, {
        classification: 'sent',
        detail: 'postcondition assertion failed',
        postconditionChecked: true,
        postconditionPassed: false,
      });
      return {
        ...baseResult,
        ok: false,
        verified: false,
        dispatched: true,
        classification: 'sent',
        input,
        verdict,
        plan,
        reason: 'postcondition assertion failed',
        observation: currentObservation,
      };
    }
    const plan = recovery.plan(request.leaseId, {
      classification: 'sent',
      detail: 'no expectedPost assertions declared',
      postconditionChecked: false,
    });
    void recovery;
    return {
      ...baseResult,
      ok: false,
      verified: false,
      dispatched: true,
      classification: 'sent',
      input,
      plan,
      reason: 'no expectedPost assertions declared',
      observation: currentObservation,
    };
  };

  const execute = async (
    raw: unknown,
    callSignal: AbortSignal = signal,
  ): Promise<CrossPlaneToolResult> => {
    const request: CrossPlaneToolRequest = crossPlaneToolRequestSchema.parse(raw);
    switch (request.kind) {
      case 'discoverTargets': {
        const view = await discoverTargets(request.intent, callSignal);
        return { kind: 'discoverTargets', ...view };
      }
      case 'acquireWindow': {
        const result = await acquireWindow(
          { targetId: request.targetId, mode: request.mode },
          callSignal,
        );
        return { kind: 'acquireWindow', ...result };
      }
      case 'observe': {
        const result = await observe({ leaseId: request.leaseId }, callSignal);
        return { kind: 'observe', ...result };
      }
      case 'switchWindow': {
        const result = await switchWindow(
          { leaseId: request.leaseId, targetId: request.targetId, mode: request.mode },
          callSignal,
        );
        return { kind: 'switchWindow', ...result };
      }
      case 'releaseWindow': {
        const result = await releaseWindow({ leaseId: request.leaseId }, callSignal);
        return { kind: 'releaseWindow', ...result };
      }
    }
  };

  const tools: CrossPlaneTools = {
    discoverTargets,
    acquireWindow,
    observe,
    async captureForVerification(leaseId, callSignal) {
      return (await readLeaseFrame(leaseId, callSignal)).frame;
    },
    switchWindow,
    releaseWindow,
    dispatch,
    execute,
    releaseAll,
  };

  const attachWindow: WindowAttachPort | undefined =
    options.host === undefined && options.probeFor === undefined
      ? undefined
      : {
          async acquire({ request, signal: callSignal }) {
            const action = request.action;
            const appHint =
              action.processName ??
              (action.executable === undefined ? undefined : basename(action.executable)) ??
              action.className;
            const view = await discoverTargets(
              {
                goal: action.reason,
                ...(appHint === undefined ? {} : { appHint }),
              },
              callSignal,
            );
            if (view.selectedTargetId === undefined) {
              throw new CapyAgentError(
                ERROR.DEVICE_WINDOW_NOT_FOUND,
                `no unique target resolved (${view.status}: ${view.reason ?? 'unknown'})`,
              );
            }
            const {
              result,
              runtime,
              probe: acquiredProbe,
            } = await acquireWindowInternal(
              { targetId: view.selectedTargetId, mode: 'write' },
              callSignal,
            );
            if (acquiredProbe === undefined) {
              throw new CapyAgentError(
                ERROR.ENVIRONMENT_UNSUPPORTED,
                'claimed window has no verified input probe',
                { detail: 'input_not_accepted' },
              );
            }
            return {
              binding: runtime.binding,
              probe: acquiredProbe,
              summary: result.summary,
              launched: result.launched,
            };
          },
        };

  const composed: ComposedRun = {
    clock,
    events,
    frames: baseFrames,
    trace,
    checkpoints,
    assertions,
    probe,
    authorization,
    runId,
    owner,
    config,
    signal,
    context,
    coordinator,
    host: options.host,
    ledger,
    targets,
    tools,
    guiWindowForLease(leaseId) {
      if (activeLeaseId !== leaseId) return undefined;
      const runtime = runtimes.get(leaseId);
      if (runtime?.guiIdentity === undefined) return undefined;
      return { identity: runtime.guiIdentity, binding: runtime.binding };
    },
    ...(attachWindow === undefined ? {} : { attachWindow }),
    tracePath: join(dataRoot, 'traces', runId, 'trace.jsonl'),
    dataRoot,
    device: getDevice,
    get deviceStarts() {
      return deviceStarted;
    },
    get disposed() {
      return disposed;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      signal.removeEventListener('abort', onAbort);
      await releaseAll();
      try {
        await context.dispose();
      } catch {
        // cleanup is best effort; the lease table was already released
      }
      if (options.disposeDevice !== false && createdDevice !== undefined) {
        const closable = createdDevice as unknown as { dispose?: () => Promise<void> };
        if (typeof closable.dispose === 'function') {
          await closable.dispose().catch(() => undefined);
        }
      }
    },
  };

  const onAbort = (): void => {
    void releaseAll();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  return composed;
}
