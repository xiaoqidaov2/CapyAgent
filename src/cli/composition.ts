import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import process from 'node:process';
import { EffectAuthorizationGate } from '../app/authorization.js';
import {
  type BootstrapOptions,
  type BootstrapResult,
  ensureBoundWindow,
} from '../app/bootstrap.js';
import {
  type BoundGuiWindow,
  type ComposedRun,
  type ComposeRunOptions,
  composeRun,
} from '../app/compose-run.js';
import { ConfigAuthority, type RunConfig as ConfigSnapshot } from '../app/config-authority.js';
import { createCredentialVault } from '../app/credential-vault.js';
import { DesktopCoordinator } from '../app/desktop-coordinator.js';
import { AssertionLedgerWriter, withLedgerWrites } from '../app/ledger-update.js';
import { AppObserver } from '../app/observer.js';
import {
  buildProbeCacheKey,
  DeviceRuntimeProbe,
  type ProbeEnvironment,
  probeCacheKeyHash,
} from '../app/probe.js';
import { StateChangeVerifier } from '../app/probe-verifier.js';
import type { WindowReadiness } from '../app/readiness.js';
import { createTargetAttachPort, type GuiWindowIdentity } from '../app/target-resolver.js';
import { WorkToolStore } from '../app/work-tools.js';
import { createProductionWorkerBroker, type WorkerDeviceSession } from '../app/worker-broker.js';
import type { WorkerPool } from '../app/worker-pool.js';
import {
  setActiveWorkerResourceManager,
  WorkerResourceManager,
  type WorkerResourceTarget,
} from '../app/worker-resources.js';
import type { FrameRef, RunMode } from '../contracts/common.js';
import type {
  DevicePort,
  DisplayHandleResolution,
  ForegroundConsent,
  IntegrityLevel,
  WindowBinding,
  WindowSummary,
} from '../contracts/device.js';
import type { AuthorizationPrompt, EffectDecision } from '../contracts/effect.js';
import { normalizeEndpointUrl } from '../contracts/endpoint.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { Scope } from '../contracts/execution.js';
import type { GameProfileRef, ProbeTarget } from '../contracts/game.js';
import { type GameProfile, gameProfileSchema } from '../contracts/game.js';
import type { HostPolicy, HostPort } from '../contracts/host.js';
import { type MemoryRecall, memoryScopeFromScope } from '../contracts/memory.js';
import {
  type HistoryLayer,
  type ModelPort,
  type ModelProfile,
  TOOL_NAMES,
} from '../contracts/model.js';
import type {
  RecognitionImage,
  RecognitionRequest,
  RecognitionResult,
  Recognizer,
} from '../contracts/recognition.js';
import type { RunCheckpoint, RunProgress, RunRequest, WorkspaceContext } from '../contracts/run.js';
import { runRequestSchema, workspaceContextSchema } from '../contracts/run.js';
import type { WindowKey } from '../contracts/run-context.js';
import type { WorkerWindowGrant } from '../contracts/worker.js';
import type { Assertion, Workflow, WorkflowRef } from '../contracts/workflow.js';
import type { LoopControlChannel } from '../core/loop/control.js';
import type { LoopResume, LoopRunOptions, ReplaySource } from '../core/loop/loop.js';
import {
  type LoopDependencies,
  type LoopResult,
  type ObservationPort,
  type PluginToolPort,
  runLoop,
  type WorkerToolPort,
} from '../core/loop/loop.js';
import type { PlanModeController } from '../core/loop/plan-mode.js';
import { defaultScopeForRoots } from '../core/loop/policy.js';
import type {
  AssertionEvaluator,
  AuthorizationGate,
  AuthorizationRequest,
  Clock,
  EventSink,
  RuntimeProbe,
  WindowAttachPort,
  WorkspaceProbe,
} from '../core/loop/ports.js';
import { MemoryProbeCacheStore, type ProbeCacheStore } from '../core/probe/cache.js';
import { type SkillRunSelection, selectSkillForRun } from '../core/skill/runtime.js';
import { MemoryStore } from '../core/store/memory-store.js';
import { FileArtifactStore } from '../core/trace/artifact-store.js';
import { FileCheckpointStore } from '../core/trace/checkpoint.js';
import { FileFrameStore } from '../core/trace/frame-store.js';
import {
  assertCheckpointResumable,
  type CheckpointExpectation,
  resumeRun,
  resumeWorkRun,
} from '../core/trace/resume.js';
import { FileTraceSink } from '../core/trace/trace-sink.js';
import { createAssertionEvaluator } from '../core/verify/assertions.js';
import {
  buildRerunRequest,
  RERUN_TASK_GOAL_TYPE,
  runWorkflowReplay,
} from '../core/workflow/runner.js';
import { readTraceSteps, TraceReplaySource } from '../core/workflow/trace-replay.js';
import { createLinuxHost } from '../device/linux/host.js';
import { WindowsHost } from '../device/windows/host-actions.js';
import { createMaaRecognitionRuntime } from '../device/windows/maa-recognition-runtime.js';
import type { MaaOcrUnavailableDetail } from '../device/windows/maa-tasker-recognizer.js';
import { Win32Query } from '../device/windows/win32-query.js';
import { WindowsDevice } from '../device/windows/windows-device.js';
import { sessionCredentialFromEnv } from '../model/config.js';
import { PiModelPort } from '../model/port.js';
import {
  createModelRuntime,
  createModelRuntimeFromSnapshot,
  type ModelChoice,
  type ModelRuntime,
} from '../model/runtime.js';
import { createChatDesktop, liveWindowFrames } from './composition-desktop.js';
import { createCliWorkerPool, resolveCliWorkerEntryPath } from './worker.js';

/**
 * 组合根（`docs/HARNESS.md` §5 第 3 项）：唯一允许把 device / model 接到 app 与 core 的地方。
 *
 * 两层：
 *   1. `runComposition` —— 纯装配 + 跑一次。端口全部由调用方注入（测试用 Mock 设备与
 *      本地假端点，生产用 `createCliPorts`）。它只做接线，不做设备或模型的决策。
 *   2. `createCliPorts` —— 真实端口：文件存储、Windows 设备、Windows 执行层、
 *      OpenAI 兼容模型端口、探测缓存。
 *
 * 分层由 `scripts/check/import-boundaries.mjs` 守卫：`src/app` 不能引 device/model，
 * `src/cli/composition*.ts` 与 `src/cli/index.ts` 才可以。
 */

export type RunConfig = {
  readonly dataRoot: string;
  readonly snapshot?: ConfigSnapshot;
  /** 通用执行层的允许根（同时也是循环里路径围栏的根）。 */
  readonly allowRoots: readonly string[];
  readonly gameProfileRef: GameProfileRef;
  readonly goal: { readonly text: string; readonly taskGoalType: string };
  readonly goalAssertions: readonly Assertion[];
  /** 缺省 explore；record/replay 需要 traceIn。 */
  readonly mode?: RunMode;
  /** record/replay 的动作日志（JSONL Trace 或完整 Trace JSON）。 */
  readonly traceIn?: string;
  /** 覆盖默认 `<dataRoot>/traces/<runId>/trace.jsonl`。 */
  readonly traceOut?: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly params?: Record<string, string | number | boolean>;
  readonly authorizationRefs?: readonly string[];
  readonly progressFields?: readonly string[];
  readonly modelProfileId?: string;
  readonly foregroundConsent?: ForegroundConsent;
  readonly settleMs?: number;
  readonly modelTimeoutMs?: number;
  readonly assertionTimeoutMs?: number;
  readonly maxDispatchRetries?: number;
  readonly trajectoryLimit?: number;
  readonly noProgressWindowSteps?: number;
  readonly systemPolicy?: string;
  /** 运行中进度出口；服务层拼 runSnapshot 用。 */
  readonly onProgress?: (progress: RunProgress) => void;
  /** 观察层诊断出口（识别失败在这里出现，不会打断运行）。 */
  readonly onObservationFailure?: (failure: { message: string }) => void;
  /** 从 `<dataRoot>/checkpoints/<runId>` 重建运行（Issue #40）；runId 必须给出。 */
  readonly resume?: boolean;
};

export type CompositionPorts = {
  readonly existingWindow?: WindowSummary;
  readonly resolveVisualAnchor?: LoopDependencies['resolveVisualAnchor'];
  readonly beforeForegroundDispatch?: () => void;
  readonly coordinator?: DesktopCoordinator;
  readonly keyOf?: (binding: WindowBinding) => WindowKey;
  readonly device: DevicePort;
  readonly host: HostPort;
  readonly model: ModelPort;
  readonly recognizer: Recognizer;
  readonly authorization: AuthorizationGate;
  readonly probeCache: ProbeCacheStore;
  readonly clock: Clock;
  readonly events: EventSink;
  /** 绑定完成后才能构造探测：探测持有 `binding`，不从窗口状态重拼。 */
  readonly createProbe: (binding: WindowBinding) => Promise<RuntimeProbe>;
  /** Fresh device binding + probe factory for worker-owned device effects (T20). */
  readonly createDevice?: () => WorkerDeviceSession;
  /** Optional target-discovery evidence forwarded to composeRun (T10/T12). */
  readonly targetDiscovery?: Pick<
    ComposeRunOptions,
    'targets' | 'windows' | 'processes' | 'shortcuts' | 'windowDetails'
  >;
};

export type CompositionResult = {
  readonly result: LoopResult;
  readonly binding: WindowBinding;
  readonly request: RunRequest;
  readonly launched: boolean;
  readonly waitedMs: number;
  /** 冷启动就绪等待；复用已有窗口时为 null。 */
  readonly readiness: WindowReadiness | null;
  /** 绑定在就绪后被刷新过（启动中窗口改了几何）。 */
  readonly rebound: boolean;
  readonly tracePath: string;
  readonly frameRoot: string;
  readonly checkpointRoot: string;
  /** 本次运行的 Skill 选择；正文只含选中项，审计已写入 `skill-selection.jsonl`。 */
  readonly skill: SkillRunSummary;
  /** 本次结果由 checkpoint 重建时存在。 */
  readonly resumedFrom?: number;
};

export type SkillRunSummary = {
  readonly selectedSkillId: string | null;
  readonly sectionIds: readonly string[];
  readonly auditPath: string;
};

let runSequence = 0;

function nextRunId(clock: Clock): string {
  runSequence += 1;
  return `run-${clock.now().toString(36)}-${runSequence}`;
}

/** 读并校验游戏档案；不合法就抛出 zod 的具体问题，不带着半个档案继续。 */
export async function readGameProfile(filePath: string): Promise<GameProfile> {
  const text = await readFile(filePath, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`game profile is not valid JSON: ${filePath}`, { cause: error });
  }
  return gameProfileSchema.parse(raw);
}

/** 档案身份 → 运行请求要的引用（内容哈希由档案自报，仓库里已有 G0 证据）。 */
export function gameProfileRefOf(profile: GameProfile): GameProfileRef {
  return { id: profile.id, version: profile.version, contentHash: profile.contentHash };
}

/** Recall confirmed facts for this run's goal and scope; advisory only. */
function recallMemoryForRun(
  dataRoot: string,
  scope: Scope,
  goalText: string,
  clock: Clock,
): MemoryRecall {
  const store = new MemoryStore(dataRoot, { clock });
  try {
    return store.recall(memoryScopeFromScope(scope), goalText);
  } finally {
    store.close();
  }
}

export function buildRunRequest(config: RunConfig, windowBindingId: string): RunRequest {
  return runRequestSchema.parse({
    schemaVersion: 1,
    sessionId: config.sessionId ?? 'cli-session',
    mode: config.mode ?? 'explore',
    goal: { text: config.goal.text, taskGoalType: config.goal.taskGoalType },
    gameProfileRef: config.gameProfileRef,
    windowBindingId,
    params: config.params ?? {},
    goalAssertions: [...config.goalAssertions],
    authorizationRefs: [...(config.authorizationRefs ?? [])],
    ...(config.modelProfileId === undefined ? {} : { modelProfileId: config.modelProfileId }),
    ...(config.foregroundConsent === undefined
      ? {}
      : { foregroundConsent: config.foregroundConsent }),
  });
}

/**
 * 运行前的 Skill 选择：只读资产库里已发布的当前版本，按查询排序，正文只加载
 * 被选中那一份。审计由 `selectSkillForRun` 追加到 `<dataRoot>/skill-selection.jsonl`。
 */
async function selectRunSkill(args: {
  readonly dataRoot: string;
  readonly clock: Clock;
  readonly runId: string;
  readonly mode: string;
  readonly gameProfileRef: GameProfileRef;
  readonly goal: { readonly text: string; readonly taskGoalType: string };
}): Promise<SkillRunSelection> {
  return selectSkillForRun({
    dataRoot: args.dataRoot,
    clock: args.clock,
    runId: args.runId,
    mode: args.mode,
    query: {
      gameProfileRef: args.gameProfileRef,
      taskGoalType: args.goal.taskGoalType,
      userGoalText: args.goal.text,
    },
  });
}

function skillSummaryOf(selection: SkillRunSelection): SkillRunSummary {
  return {
    selectedSkillId: selection.decision.selectedSkillId,
    sectionIds: selection.sections.map((section) => section.sectionId),
    auditPath: selection.auditPath,
  };
}

/**
 * 运行期装配（探索与复跑共用）：绑定 → trace/frame/checkpoint → 观察/断言 → 探测。
 * 只有执行体不同；这样 rerun 不会长出一套自己的存储或绑定路径。
 */
type RunRuntime = {
  readonly runId: string;
  readonly bootstrap: BootstrapResult;
  readonly frames: FileFrameStore;
  readonly trace: FileTraceSink;
  readonly checkpoints: FileCheckpointStore;
  readonly observer: AppObserver;
  readonly assertions: AssertionEvaluator;
  readonly probe: RuntimeProbe;
  readonly tracePath: string;
  readonly frameRoot: string;
  readonly checkpointRoot: string;
  /** 恢复种子：循环据此续接账本、用量与 trace 分段。 */
  readonly resume?: LoopResume;
};

async function openRunRuntime(args: {
  readonly config: RunConfig;
  readonly ports: CompositionPorts;
  readonly launch: BootstrapOptions;
  readonly signal: AbortSignal;
  readonly sleep?: (ms: number) => Promise<void>;
  /** 恢复时用于校验 checkpoint 与本次请求同源。 */
  readonly resumeExpectation?: CheckpointExpectation;
  /** 恢复门要校验的入口断言；explore 没有入口断言，只重新观察。 */
  readonly entryAssertions?: readonly Assertion[];
}): Promise<RunRuntime> {
  const { config, ports } = args;
  // 运行标识先定下来：就绪事件在探测之前发出，也要带同一个 runId。
  const runId = config.runId ?? nextRunId(ports.clock);
  const frameRoot = join(config.dataRoot, 'frames');
  const checkpointRoot = join(config.dataRoot, 'checkpoints');
  // 每个存储自己负责目录后缀：checkpoint 落在 <root>/checkpoints/<runId>/。
  const checkpoints = new FileCheckpointStore(config.dataRoot);

  // 恢复必须在启动/绑定之前失败：checkpoint 缺失、版本不符或副作用未确认时
  // 不应该先把游戏拉起来。
  let checkpoint: RunCheckpoint | undefined;
  if (config.resume === true) {
    const loaded = await checkpoints.read(runId);
    if (loaded === null) {
      throw new CapyAgentError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `run ${runId} has no checkpoint under ${checkpointRoot}`,
      );
    }
    checkpoint = loaded;
    assertCheckpointResumable(checkpoint, args.resumeExpectation ?? {});
  }

  const bootstrap =
    ports.existingWindow === undefined
      ? await ensureBoundWindow({
          device: ports.device,
          host: ports.host,
          gameProfileRef: config.gameProfileRef,
          options: args.launch,
          clock: ports.clock,
          ...(args.sleep === undefined ? {} : { sleep: args.sleep }),
          events: ports.events,
          runId,
          signal: args.signal,
        })
      : {
          binding: await ports.device.bind({
            gameProfileRef: config.gameProfileRef,
            hwndHex: ports.existingWindow.hwndHex,
            expected: {
              processName: ports.existingWindow.processName,
              className: ports.existingWindow.className,
            },
          }),
          launched: false,
          waitedMs: 0,
          readiness: null,
          rebound: false,
        };

  const frames = new FileFrameStore(frameRoot);
  const tracePath = config.traceOut ?? join(config.dataRoot, 'traces', runId, 'trace.jsonl');
  const trace = await FileTraceSink.open(tracePath);

  const ledger = new AssertionLedgerWriter(ports.clock);
  const observer = new AppObserver({
    recognizer: ports.recognizer,
    ledger,
    ...(config.onObservationFailure === undefined
      ? {}
      : { onFailure: config.onObservationFailure }),
  });
  const assertions = withLedgerWrites({
    inner: createAssertionEvaluator({ recognizer: ports.recognizer, clock: ports.clock }),
    ledger,
  });
  const probe = await ports.createProbe(bootstrap.binding);

  let resume: LoopResume | undefined;
  if (checkpoint !== undefined) {
    // Trace 必须正好停在 checkpoint 记录的位置：多一条说明动作可能已发出但未
    // 提交账本，少一条说明证据缺失。两种都不允许「猜着续跑」。
    assertCheckpointResumable(checkpoint, {
      ...(args.resumeExpectation ?? {}),
      traceSeq: trace.seq,
    });
    const gate = await resumeRun({
      checkpoint,
      entryAssertions: [...(args.entryAssertions ?? [])],
      clock: ports.clock,
      capture: ({ signal }) => ports.device.screenshot({ signal }),
      assertions,
      assertionTimeoutMs: config.assertionTimeoutMs ?? 2_000,
      signal: args.signal,
      ...(args.resumeExpectation === undefined ? {} : { expectation: args.resumeExpectation }),
    });
    resume = { checkpoint, budgetStartedAt: gate.budgetStartedAt };
  }

  return {
    runId,
    bootstrap,
    frames,
    trace,
    checkpoints,
    observer,
    assertions,
    probe,
    tracePath,
    frameRoot,
    checkpointRoot,
    ...(resume === undefined ? {} : { resume }),
  };
}

/**
 * Unified window execution plane (T12): composeRun owns the coordinator,
 * RunContext, attempt ledger, target discovery and cross-plane tools. The
 * bootstrap binding is attached to that shared context so the loop's direct
 * window actions and pre-dispatch revalidation use the same lease table.
 */
async function openWindowExecutionPlane(args: {
  readonly config: RunConfig;
  readonly ports: CompositionPorts;
  readonly runtime: RunRuntime;
  readonly launch: BootstrapOptions;
  readonly signal: AbortSignal;
  readonly probeRequest: (bindingId: string) => RunRequest;
}): Promise<{
  readonly composed: ComposedRun;
  readonly coordinator: DesktopCoordinator;
  readonly foreground?: LoopRunOptions['foreground'];
  readonly foregroundLeaseId?: string | undefined;
  readonly scope: Scope;
  readonly binding: WindowBinding;
  readonly probeRequest: (bindingId: string) => RunRequest;
}> {
  const { config, ports, runtime } = args;
  const baseConfig = config.snapshot ?? (await currentSnapshot(config.dataRoot, ports.clock));
  const coordinator =
    ports.coordinator ??
    new DesktopCoordinator({
      dbPath: join(config.dataRoot, 'leases.sqlite'),
      clock: () => ports.clock.now(),
    });
  const scope = defaultScopeForRoots(config.allowRoots, ports.authorization.scopeRev ?? 0);
  const discovery = ports.targetDiscovery;
  const discoveryOptions =
    discovery === undefined
      ? {}
      : {
          ...(discovery.targets === undefined ? {} : { targets: discovery.targets }),
          ...(discovery.windows === undefined ? {} : { windows: discovery.windows }),
          ...(discovery.processes === undefined ? {} : { processes: discovery.processes }),
          ...(discovery.shortcuts === undefined ? {} : { shortcuts: discovery.shortcuts }),
          ...(discovery.windowDetails === undefined
            ? {}
            : { windowDetails: discovery.windowDetails }),
        };
  try {
    const composed = await composeRun(
      baseConfig,
      { runId: runtime.runId, agentId: 'main' },
      args.signal,
      {
        clock: ports.clock,
        events: ports.events,
        dataRoot: config.dataRoot,
        runId: runtime.runId,
        mode: config.mode ?? 'explore',
        ...(config.sessionId === undefined ? {} : { sessionId: config.sessionId }),
        allowedRoots: config.allowRoots,
        scope,
        coordinator,
        authorization: ports.authorization,
        host: ports.host,
        deviceFactory: () => ports.device,
        disposeDevice: false,
        recognizer: ports.recognizer,
        assertions: runtime.assertions,
        probe: runtime.probe,
        trace: runtime.trace,
        checkpoints: runtime.checkpoints,
        baseFrames: runtime.frames,
        gameProfileRef: config.gameProfileRef,
        allowedExecutables: [args.launch.executable],
        ...discoveryOptions,
        probeFor: async ({ binding, signal }) => {
          const probe = await ports.createProbe(binding);
          return probe.run({ request: args.probeRequest(binding.bindingId), signal });
        },
      },
    );
    let foreground: LoopRunOptions['foreground'];
    let foregroundLeaseId: string | undefined;
    if (ports.existingWindow === undefined) {
      composed.context.attachBinding(runtime.bootstrap.binding);
    } else {
      if (!ports.keyOf || !ports.coordinator) throw new Error('前台复演缺少窗口身份及租约协调器');
      const windowKey = ports.keyOf(runtime.bootstrap.binding);
      const owner = composed.context.owner;
      const acquired = await coordinator.acquire(owner, windowKey, 'write', args.signal, {
        scopeRev: scope.rev,
      });
      if (!acquired.ok) {
        await composed.dispose();
        throw new Error(`复演窗口租约被拒绝：${acquired.code}`);
      }
      composed.context.bindLease(acquired.lease, runtime.bootstrap.binding);
      foregroundLeaseId = acquired.lease.leaseId;
      foreground = async (dispatch) => {
        const result = await coordinator.withForeground(
          { owner, leaseId: acquired.lease.leaseId, windowKey, signal: args.signal },
          () => {
            args.signal.throwIfAborted();
            ports.beforeForegroundDispatch?.();
            return dispatch();
          },
        );
        if (!result.ok)
          throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, `目标不在前台：${result.code}`);
        return result.value;
      };
    }
    return {
      foreground,
      foregroundLeaseId,
      composed,
      coordinator,
      scope,
      binding: runtime.bootstrap.binding,
      probeRequest: args.probeRequest,
    };
  } catch (error) {
    if (coordinator !== ports.coordinator) await coordinator.close().catch(() => undefined);
    throw error;
  }
}

/**
 * 跑一次完整运行：引导 → 绑定 → 探测 → 观察/决策/执行/验证/记录 → 结束。
 *
 * 端口全部注入；本函数只负责装配与时序，不替任何一方做决定。
 */
export async function runComposition(args: {
  readonly replay?: ReplaySource;
  readonly entryAssertions?: readonly Assertion[];
  readonly config: RunConfig;
  readonly ports: CompositionPorts;
  readonly launch: BootstrapOptions;
  readonly signal: AbortSignal;
  /** 服务层控制面（pause/resume/cancelStep/correct/snapshot）。 */
  readonly control?: LoopControlChannel;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Plan mode gate: producing effects require a confirmed plan revision. */
  readonly planMode?: PlanModeController;
  /** MCP/plugin invocation facade from the GUI service. */
  readonly pluginHost?: PluginToolPort;
}): Promise<CompositionResult> {
  const { config, ports } = args;
  const mode = config.mode ?? 'explore';

  if (mode === 'rerun') {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'a workflow rerun needs a Workflow replay source; use runWorkflowReplayComposition',
    );
  }
  if (mode === 'work') {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'a work run has no game window; use runWorkComposition',
    );
  }
  if (mode !== 'explore' && config.traceIn === undefined && args.replay === undefined) {
    throw new CapyAgentError(
      ERROR.TRACE_INSUFFICIENT,
      `${mode} mode needs traceIn: the action journal to record or replay`,
    );
  }

  const traceSteps =
    mode !== 'explore' && config.traceIn !== undefined
      ? await readTraceSteps(config.traceIn)
      : undefined;
  const runtime = await openRunRuntime({
    ...args,
    resumeExpectation: { mode },
    entryAssertions: args.entryAssertions ?? [],
  });
  const request = buildRunRequest(config, runtime.bootstrap.binding.bindingId);

  // 决策上下文的 Skill 层由真实生产者提供：查询来自本次请求，正文只加载选中项。
  const skillSelection = await selectRunSkill({
    dataRoot: config.dataRoot,
    clock: ports.clock,
    runId: runtime.runId,
    mode,
    gameProfileRef: config.gameProfileRef,
    goal: {
      text: request.goal.text,
      taskGoalType: request.goal.taskGoalType ?? mode,
    },
  });

  let replay: ReplaySource | undefined = args.replay;
  if (traceSteps) {
    replay = new TraceReplaySource(
      traceSteps,
      mode === 'record' ? 'human' : 'workflow',
      runtime.resume?.checkpoint.budget.stepsUsed ?? 0,
    );
  }

  // One source for the fence and for what the model may read back (#79).
  const hostRoots = [...config.allowRoots];
  const memoryScope = defaultScopeForRoots(config.allowRoots);
  const memory = recallMemoryForRun(config.dataRoot, memoryScope, request.goal.text, ports.clock);
  const { composed, coordinator, scope, binding, probeRequest, foreground, foregroundLeaseId } =
    await openWindowExecutionPlane({
      config,
      ports,
      runtime,
      launch: args.launch,
      signal: args.signal,
      probeRequest: (bindingId) => buildRunRequest(config, bindingId),
    });
  const workspaceRoot = config.allowRoots[0] ?? config.dataRoot;
  const windowId = binding.bindingId;
  const workerRuntime = createWorkersForRun({
    composed,
    model: ports.model,
    clock: ports.clock,
    runId: runtime.runId,
    scope,
    workspaceRoot,
    dataRoot: config.dataRoot,
    ...(config.systemPolicy === undefined ? {} : { systemPolicy: config.systemPolicy }),
    ...(config.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: config.modelTimeoutMs }),
    ...(ports.createDevice === undefined ? {} : { createDevice: ports.createDevice }),
    gameProfileRef: config.gameProfileRef,
    recognizer: ports.recognizer,
    probeRequest,
    events: ports.events,
    parentWindows: [{ windowId, mode: 'write' }],
    targets: [
      {
        targetId: windowId,
        windowId,
        windowKey: {
          desktopId: 'desktop:default',
          pid: binding.pid,
          processStartedAt: binding.processStartedAt ?? binding.boundAt,
          hwndHex: binding.hwndHex,
          generation: 0,
          accountScope: 'default',
        },
        workspaceRoot,
      },
    ],
    signal: args.signal,
  });
  try {
    const dependencies: LoopDependencies = {
      ports: composed,
      model: ports.model,
      device: ports.device,
      observer: runtime.observer,
      host: ports.host,
      ledger: composed.ledger,
      artifacts: new FileArtifactStore(config.dataRoot, { readableRoots: hostRoots }),
      hostPolicy: { allowedRoots: hostRoots },
      context: composed.context,
      crossPlane: composed.tools,
      ...(ports.resolveVisualAnchor && foregroundLeaseId
        ? { resolveVisualAnchor: ports.resolveVisualAnchor, foregroundLeaseId }
        : {}),
      ...(composed.attachWindow === undefined ? {} : { attachWindow: composed.attachWindow }),
      ...(workerRuntime.workers === undefined ? {} : { workers: workerRuntime.workers }),
      memory,
      ...(args.planMode === undefined ? {} : { planMode: args.planMode }),
      ...(args.pluginHost === undefined ? {} : { pluginHost: args.pluginHost }),
      ...(replay === undefined ? {} : { replay }),
    };

    const options: LoopRunOptions = {
      signal: args.signal,
      runId: runtime.runId,
      ...(runtime.resume === undefined ? {} : { resume: runtime.resume }),
      ...(args.control === undefined ? {} : { control: args.control }),
      ...(config.onProgress === undefined ? {} : { onProgress: config.onProgress }),
      ...(config.settleMs === undefined ? {} : { settleMs: config.settleMs }),
      ...(config.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: config.modelTimeoutMs }),
      ...(config.assertionTimeoutMs === undefined
        ? {}
        : { assertionTimeoutMs: config.assertionTimeoutMs }),
      ...(config.maxDispatchRetries === undefined
        ? {}
        : { maxDispatchRetries: config.maxDispatchRetries }),
      ...(config.trajectoryLimit === undefined ? {} : { trajectoryLimit: config.trajectoryLimit }),
      ...(config.noProgressWindowSteps === undefined
        ? {}
        : { noProgressWindowSteps: config.noProgressWindowSteps }),
      ...(config.progressFields === undefined ? {} : { progressFields: config.progressFields }),
      ...(foreground === undefined
        ? {}
        : { foreground, strictReplay: true, entryAssertions: [...(args.entryAssertions ?? [])] }),
      ...(config.systemPolicy === undefined ? {} : { systemPolicy: config.systemPolicy }),
      skill: skillSelection.layer,
    };

    const result = await runLoop(dependencies, request, options);
    if (mode !== 'explore' && result.modelCalls !== 0) {
      throw new CapyAgentError(
        ERROR.MODEL_REQUEST_FAILED,
        `${mode} called a model ${result.modelCalls} time(s); the deterministic run is invalid`,
      );
    }
    return {
      result,
      binding: runtime.bootstrap.binding,
      request,
      launched: runtime.bootstrap.launched,
      waitedMs: runtime.bootstrap.waitedMs,
      readiness: runtime.bootstrap.readiness,
      rebound: runtime.bootstrap.rebound,
      tracePath: runtime.trace.filePath,
      frameRoot: runtime.frameRoot,
      checkpointRoot: runtime.checkpointRoot,
      skill: skillSummaryOf(skillSelection),
      ...(runtime.resume === undefined ? {} : { resumedFrom: runtime.resume.checkpoint.traceSeq }),
    };
  } finally {
    await workerRuntime.dispose().catch(() => undefined);
    await composed.dispose().catch(() => undefined);
    if (coordinator !== ports.coordinator) await coordinator.close().catch(() => undefined);
  }
}

/**
 * 复跑一次已发布 Workflow：与 `runComposition` 共用绑定、存储、观察/断言与探测，
 * 执行体换成 `runWorkflowReplay`（`mode='rerun'`、零模型调用）。
 *
 * `workflowRef` 指的版本与 `workflow` 必须一致；调用方负责从资产库取「已发布且为
 * 当前版本」的那份（GUI 服务用 `resolveWorkflow`）。请求由 runner 依据 Workflow
 * 重建，goal 断言不取自 explore 的运行配置。
 */
export async function runWorkflowReplayComposition(args: {
  readonly config: RunConfig;
  readonly workflow: Workflow;
  readonly workflowRef: WorkflowRef;
  readonly ports: CompositionPorts;
  readonly launch: BootstrapOptions;
  readonly signal: AbortSignal;
  readonly control?: LoopControlChannel;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<CompositionResult> {
  const { config, ports } = args;
  if ((config.mode ?? 'explore') !== 'rerun') {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'runWorkflowReplayComposition needs mode=rerun',
    );
  }

  if (args.workflow.compatibility.platform !== (ports.existingWindow ? 'linux' : 'windows'))
    throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, '工作流平台与执行设备不匹配');
  const runtime = await openRunRuntime({
    ...args,
    resumeExpectation: { mode: 'rerun', workflowRef: args.workflowRef },
    entryAssertions: args.workflow.entryAssertions,
  });
  // 复跑请求由 runner 用 Workflow 重建（`workflow_rerun`）；选择查询与它保持一致。
  const skillSelection = await selectRunSkill({
    dataRoot: config.dataRoot,
    clock: ports.clock,
    runId: runtime.runId,
    mode: 'rerun',
    gameProfileRef: config.gameProfileRef,
    goal: { text: args.workflow.name, taskGoalType: RERUN_TASK_GOAL_TYPE },
  });
  const { composed, coordinator, foreground, foregroundLeaseId } = await openWindowExecutionPlane({
    config,
    ports,
    runtime,
    launch: args.launch,
    signal: args.signal,
    probeRequest: (bindingId) =>
      buildRerunRequest({
        workflow: args.workflow,
        workflowRef: args.workflowRef,
        sessionId: config.sessionId ?? 'cli-session',
        windowBindingId: bindingId,
        gameProfileRef: config.gameProfileRef,
        ...(config.params === undefined ? {} : { params: config.params }),
        ...(config.authorizationRefs === undefined
          ? {}
          : { authorizationRefs: [...config.authorizationRefs] }),
      }),
  });
  try {
    const replay = await runWorkflowReplay(
      {
        ports: composed,
        device: ports.device,
        observer: runtime.observer,
        context: composed.context,
        host: ports.host,
        ledger: composed.ledger,
        crossPlane: composed.tools,
        ...(ports.resolveVisualAnchor && foregroundLeaseId
          ? { resolveVisualAnchor: ports.resolveVisualAnchor, foregroundLeaseId }
          : {}),
        ...(composed.attachWindow === undefined ? {} : { attachWindow: composed.attachWindow }),
      },
      {
        workflow: args.workflow,
        workflowRef: args.workflowRef,
        sessionId: config.sessionId ?? 'cli-session',
        windowBindingId: runtime.bootstrap.binding.bindingId,
        gameProfileRef: config.gameProfileRef,
        ...(config.params === undefined ? {} : { params: config.params }),
        ...(config.authorizationRefs === undefined
          ? {}
          : { authorizationRefs: [...config.authorizationRefs] }),
      },
      {
        signal: args.signal,
        runId: runtime.runId,
        ...(runtime.resume === undefined ? {} : { resume: runtime.resume }),
        ...(runtime.resume === undefined
          ? {}
          : { skipActions: runtime.resume.checkpoint.budget.stepsUsed }),
        ...(args.control === undefined ? {} : { control: args.control }),
        ...(config.settleMs === undefined ? {} : { settleMs: config.settleMs }),
        ...(config.assertionTimeoutMs === undefined
          ? {}
          : { assertionTimeoutMs: config.assertionTimeoutMs }),
        skill: skillSelection.layer,
        ...(foreground === undefined
          ? {}
          : { foreground, strictReplay: true, entryAssertions: args.workflow.entryAssertions }),
      },
    );

    return {
      result: replay.run,
      binding: runtime.bootstrap.binding,
      request: replay.request,
      launched: runtime.bootstrap.launched,
      waitedMs: runtime.bootstrap.waitedMs,
      readiness: runtime.bootstrap.readiness,
      rebound: runtime.bootstrap.rebound,
      tracePath: runtime.trace.filePath,
      frameRoot: runtime.frameRoot,
      checkpointRoot: runtime.checkpointRoot,
      skill: skillSummaryOf(skillSelection),
      ...(runtime.resume === undefined ? {} : { resumedFrom: runtime.resume.checkpoint.traceSeq }),
    };
  } finally {
    await composed.dispose().catch(() => undefined);
    if (coordinator !== ports.coordinator) await coordinator.close().catch(() => undefined);
  }
}

/* ------------------------------------------------------------------ work run */

/**
 * `work` run config (TRD §3.9A): no game profile, no window, no executable.
 * The workspace is built from the allowed roots; the first root is the workspace
 * root and the start point for shell and relative paths.
 */
export type WorkRunConfig = {
  readonly guiWindow?: {
    readonly previous?: GuiWindowIdentity | undefined;
    readonly update?: (target: BoundGuiWindow | undefined) => void;
  };
  readonly skill?: LoopRunOptions['skill'];
  readonly memory?: MemoryRecall;
  readonly snapshot?: ConfigSnapshot;
  readonly chat?: LoopRunOptions['chat'];
  readonly dataRoot: string;
  readonly workspaceRoot: string;
  readonly allowedRoots: readonly string[];
  readonly goal: string;
  readonly sessionId: string;
  readonly runId?: string;
  readonly modelProfileId?: string;
  readonly systemPolicy?: string;
  /** Earlier rounds of the same session; derived by the caller from its store. */
  readonly history?: HistoryLayer;
  readonly modelTimeoutMs?: number;
  readonly assertionTimeoutMs?: number;
  readonly trajectoryLimit?: number;
  readonly onProgress?: (progress: RunProgress) => void;
  /** Rebuild an existing work run from `<dataRoot>/checkpoints/<runId>` (Issue #65). */
  readonly resume?: boolean;
  /** Executables the target protocol may launch after authorization. */
  readonly allowedExecutables?: readonly string[];
};

export type WorkPorts = {
  readonly desktop?: { resolveVisualAnchor?: LoopDependencies['resolveVisualAnchor'] } & Pick<
    ComposeRunOptions,
    | 'deviceFactory'
    | 'disposeDevice'
    | 'targets'
    | 'windowDetails'
    | 'probeFor'
    | 'coordinator'
    | 'recognizer'
    | 'frames'
    | 'baseFrames'
    | 'foregroundOnly'
    | 'assertActiveBinding'
    | 'onObservedFrame'
  >;
  readonly ledger?: ComposeRunOptions['ledger'];
  readonly host: HostPort;
  readonly model: ModelPort;
  readonly authorization: AuthorizationGate;
  readonly clock: Clock;
  readonly events: EventSink;
  /** Unified execution plane (0.2.0): window/vision/input are no longer excluded. */
  readonly device?: DevicePort;
  readonly observer?: ObservationPort;
  readonly assertions?: AssertionEvaluator;
  readonly probe?: RuntimeProbe;
  readonly recognizer?: Recognizer;
  readonly attachWindow?: WindowAttachPort;
};

export type WorkCompositionResult = {
  readonly result: LoopResult;
  readonly request: RunRequest;
  readonly workspace: WorkspaceContext;
  readonly tracePath: string;
  readonly checkpointRoot: string;
};

/**
 * The filesystem half of the work precheck (TRD §3.9A rule 2). It checks every
 * allowed root exists and is writable, and that `cwd` stays inside one of them.
 * It never starts a process, binds a window or captures a frame.
 */
export class FilesystemWorkspaceProbe implements WorkspaceProbe {
  async run(args: { workspace: WorkspaceContext; signal: AbortSignal }): Promise<void> {
    const { workspace, signal } = args;
    const fail = (message: string): never => {
      throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, message, {
        detail: 'workspace_unavailable',
      });
    };
    if (signal.aborted) throw signal.reason;
    const roots: string[] = [];
    for (const root of workspace.allowedRoots) {
      const info = await stat(root).catch(() => undefined);
      if (info === undefined || !info.isDirectory()) {
        return fail(`allowed root is missing or not a directory: ${root}`);
      }
      const real = await realpath(root).catch(() => undefined);
      if (real === undefined) return fail(`allowed root cannot be resolved: ${root}`);
      roots.push(real);
      // A temp directory proves writability and is removed immediately.
      const probeDir = await mkdtemp(join(real, '.capyagent-probe-')).catch(() =>
        fail(`allowed root is not writable: ${root}`),
      );
      await rm(probeDir, { recursive: true, force: true });
    }
    if (signal.aborted) throw signal.reason;
    const realCwd = await realpath(workspace.cwd).catch(() => undefined);
    if (realCwd === undefined)
      return fail(`working directory cannot be resolved: ${workspace.cwd}`);
    const inside = roots.some(
      (root) => realCwd === root || realCwd.startsWith(root.endsWith(sep) ? root : `${root}${sep}`),
    );
    if (!inside) return fail(`working directory is outside every allowed root: ${workspace.cwd}`);
  }
}

/**
 * Run one `work` round: no launch, no bind, no probe, no screenshot. The loop,
 * state machine, guard, Trace and authorization are the same as a window run.
 */
function windowKeySignature(key: WindowKey): string {
  return [
    key.desktopId,
    key.hwndHex.toLowerCase(),
    String(key.pid),
    key.processStartedAt,
    String(key.generation),
    key.accountScope,
  ].join('\u0000');
}

function createWorkersForRun(args: {
  readonly composed: ComposedRun;
  readonly model: ModelPort;
  readonly clock: Clock;
  readonly runId: string;
  readonly scope: Scope;
  readonly workspaceRoot: string;
  readonly dataRoot: string;
  readonly systemPolicy?: string;
  readonly modelTimeoutMs?: number;
  readonly parentWindows?: readonly WorkerWindowGrant[];
  readonly targets?: readonly WorkerResourceTarget[];
  readonly createDevice?: () => WorkerDeviceSession;
  readonly gameProfileRef?: GameProfileRef;
  readonly recognizer?: Recognizer;
  readonly probeRequest?: (bindingId: string) => RunRequest;
  readonly chat?: LoopRunOptions['chat'];
  readonly events?: EventSink;
  readonly signal: AbortSignal;
}): { readonly workers?: WorkerToolPort; dispose(): Promise<void> } {
  if (!existsSync(resolveCliWorkerEntryPath())) {
    if (args.chat) throw new Error('缺少子代理入口，请检查 Linux 安装包');
    return { dispose: async () => undefined };
  }
  let pool: WorkerPool | undefined;
  const manager = new WorkerResourceManager({
    coordinator: args.composed.coordinator,
    clock: args.clock,
    ownershipLogPath: join(args.dataRoot, 'ownership.jsonl'),
    targets: args.targets ?? [],
  }).activate();
  setActiveWorkerResourceManager(manager);
  const targetByWindowId = new Map<string, WorkerResourceTarget>();
  for (const target of args.targets ?? []) {
    targetByWindowId.set(target.windowId ?? target.targetId, target);
    targetByWindowId.set(target.targetId, target);
  }
  const innerBroker = createProductionWorkerBroker({
    ...(args.chat ? { chat: args.chat } : {}),
    model: args.model,
    ...(args.composed.host === undefined ? {} : { host: args.composed.host }),
    authorization: args.composed.authorization,
    clock: args.clock,
    runId: args.runId,
    parentAgentId: 'main',
    workspaceRoot: args.workspaceRoot,
    ...(args.chat || args.systemPolicy === undefined ? {} : { systemPolicy: args.systemPolicy }),
    ...(args.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: args.modelTimeoutMs }),
    ...(args.createDevice === undefined ? {} : { createDevice: args.createDevice }),
    ...(args.gameProfileRef === undefined ? {} : { gameProfileRef: args.gameProfileRef }),
    ...(args.recognizer === undefined ? {} : { recognizer: args.recognizer }),
    ...(args.probeRequest === undefined ? {} : { probeRequest: args.probeRequest }),
    ...(args.targets === undefined
      ? {}
      : {
          resolveWindowTarget: (windowId: string) => targetByWindowId.get(windowId)?.windowKey,
        }),
    getPool: () => pool,
  });
  const emitWorkerNode = (agentId: string): void => {
    if (args.events === undefined || pool === undefined) return;
    const node = pool.tree().workers.find((worker) => worker.agentId === agentId);
    if (node === undefined) return;
    args.events.emit({
      type: 'worker.updated',
      runId: args.runId,
      stepId: '',
      state: 'Acting',
      timestamp: new Date(args.clock.now()).toISOString(),
      worker: node,
    });
  };
  pool = createCliWorkerPool({
    runId: args.runId,
    parentAgentId: 'main',
    parentScope: args.scope,
    // Only brokered host capabilities; workers never inherit plugin schemas or a display.
    parentTools: args.chat
      ? [
          'readFile',
          'listDir',
          'searchFiles',
          'writeFile',
          'applyPatch',
          'deletePath',
          'makeDir',
          'movePath',
          'shell',
          'done',
        ]
      : [...TOOL_NAMES],
    parentWindows: args.parentWindows ?? [],
    ledger: args.composed.ledger,
    broker: manager.createBroker(innerBroker),
    workerWorkspaceRoot: args.workspaceRoot,
    clock: args.clock,
    resourceHooks: manager.poolHooks(),
    traceSink: (event) => {
      if (
        event.type === 'worker.spawned' ||
        event.type === 'worker.finished' ||
        event.type === 'worker.claim.recorded'
      ) {
        emitWorkerNode(event.agentId);
      }
    },
    signal: args.signal,
  });
  const activePool = pool;
  const context = args.composed.context;
  const parentOwner = context.owner;
  return {
    workers: {
      spawnAgent: (input) => activePool.spawnAgent(input),
      joinAgent: async (agentId) => {
        const grant = activePool.grantOf(agentId);
        if (grant !== undefined) {
          const conflictKeys = new Set<string>();
          for (const windowGrant of grant.windows) {
            const target = targetByWindowId.get(windowGrant.windowId);
            if (target !== undefined) conflictKeys.add(windowKeySignature(target.windowKey));
          }
          if (conflictKeys.size > 0) {
            for (const lease of context.leases.list()) {
              if (
                lease.owner.runId !== parentOwner.runId ||
                lease.owner.agentId !== parentOwner.agentId ||
                lease.mode !== 'write'
              ) {
                continue;
              }
              if (conflictKeys.has(windowKeySignature(lease.windowKey))) {
                context.releaseLease(lease.leaseId, parentOwner);
              }
            }
          }
        }
        return activePool.joinAgent(agentId);
      },
      cancelAgent: (agentId, reason) => activePool.cancelAgent(agentId, reason),
    },
    dispose: async () => {
      await activePool.revoke('run_finished').catch(() => undefined);
      await manager.close().catch(() => undefined);
      setActiveWorkerResourceManager(undefined);
    },
  };
}

export async function runWorkComposition(args: {
  readonly config: WorkRunConfig;
  readonly ports: WorkPorts;
  readonly signal: AbortSignal;
  readonly control?: LoopControlChannel;
  /** Plan mode gate for this round. */
  readonly planMode?: PlanModeController;
  /** MCP/plugin invocation facade from the GUI service. */
  readonly pluginHost?: PluginToolPort;
}): Promise<WorkCompositionResult> {
  const { config, ports } = args;
  const workspace = workspaceContextSchema.parse({
    root: resolve(config.workspaceRoot),
    cwd: resolve(config.workspaceRoot),
    allowedRoots: config.allowedRoots.map((root) => resolve(root)),
  });
  const runId = config.runId ?? nextRunId(ports.clock);
  const checkpoints = new FileCheckpointStore(config.dataRoot);
  const checkpointRoot = join(config.dataRoot, 'checkpoints');

  // The recovery gate reads no device and writes nothing: a checkpoint that
  // fails version, ledger, mode or pending-side-effect checks stops before the
  // Trace is even opened, so a rejected resume never appends evidence.
  let checkpoint: RunCheckpoint | undefined;
  if (config.resume === true) {
    if (config.runId === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'resuming a work run requires the runId recorded in its checkpoint',
      );
    }
    const loaded = await checkpoints.read(runId);
    if (loaded === null) {
      throw new CapyAgentError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `run ${runId} has no checkpoint under ${checkpointRoot}`,
      );
    }
    checkpoint = loaded;
    if (checkpoint.continuity?.assetVersions.chatBinding && !config.chat)
      throw new CapyAgentError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        '请通过 chat --resume <会话> --recover <运行> 恢复 Linux 会话',
      );
    assertCheckpointResumable(checkpoint, { mode: 'work' });
  }

  const tracePath = join(config.dataRoot, 'traces', runId, 'trace.jsonl');
  const trace = await FileTraceSink.open(tracePath);

  let resume: LoopResume | undefined;
  if (checkpoint !== undefined) {
    // Trace must stop exactly at the committed step; the workspace is re-probed
    // and its digest compared before the loop may decide anything.
    const gate = await resumeWorkRun({
      checkpoint,
      workspace,
      clock: ports.clock,
      probe: new FilesystemWorkspaceProbe(),
      signal: args.signal,
      traceSeq: trace.seq,
    });
    resume = { checkpoint, budgetStartedAt: gate.budgetStartedAt };
  }

  const request = runRequestSchema.parse({
    schemaVersion: 1,
    sessionId: config.sessionId,
    mode: 'work',
    goal: { text: config.goal, taskGoalType: 'work' },
    params: {},
    authorizationRefs: [],
    ...(config.modelProfileId === undefined ? {} : { modelProfileId: config.modelProfileId }),
  });

  // Unified execution plane (0.2.0): composeRun owns the coordinator, RunContext,
  // lazy device, target discovery and cross-plane tool facade for this run.
  const baseConfig = config.snapshot ?? (await currentSnapshot(config.dataRoot, ports.clock));
  const coordinator =
    ports.desktop?.coordinator ??
    new DesktopCoordinator({
      dbPath: join(config.dataRoot, 'leases.sqlite'),
      clock: () => ports.clock.now(),
    });
  const injectedDevice = ports.device;
  const workScope = defaultScopeForRoots(workspace.allowedRoots, ports.authorization.scopeRev ?? 0);
  const composed = await composeRun(baseConfig, { runId, agentId: 'main' }, args.signal, {
    clock: ports.clock,
    events: ports.events,
    dataRoot: config.dataRoot,
    runId,
    sessionId: config.sessionId,
    workspaceRoot: workspace.root,
    allowedRoots: workspace.allowedRoots,
    scope: workScope,
    coordinator,
    authorization: ports.authorization,
    host: ports.host,
    ...(injectedDevice === undefined ? {} : { deviceFactory: () => injectedDevice }),
    ...ports.desktop,
    ...(config.guiWindow === undefined ? {} : { retainGuiWindowIdentity: true }),
    ...(ports.ledger ? { ledger: ports.ledger } : {}),
    ...(ports.recognizer === undefined ? {} : { recognizer: ports.recognizer }),
    ...(ports.assertions === undefined ? {} : { assertions: ports.assertions }),
    ...(ports.probe === undefined ? {} : { probe: ports.probe }),
    trace,
    checkpoints,
    ...(config.allowedExecutables === undefined
      ? {}
      : { allowedExecutables: config.allowedExecutables }),
  });
  const hostRoots = workspace.allowedRoots;
  const device = injectedDevice ?? lazyDevicePort(() => composed.device());
  const memory =
    config.memory ?? recallMemoryForRun(config.dataRoot, workScope, request.goal.text, ports.clock);
  const artifacts = new FileArtifactStore(config.dataRoot, { readableRoots: hostRoots });
  const workTools = new WorkToolStore({
    workspaceRoot: workspace.root,
    runProcess: (request) => {
      if (ports.host.runProcess === undefined) {
        return Promise.reject(
          new CapyAgentError(
            ERROR.ENVIRONMENT_UNSUPPORTED,
            'host does not support structured workspace processes',
            { detail: 'run_process_unavailable' },
          ),
        );
      }
      return ports.host.runProcess(config.chat ? { ...request, signal: args.signal } : request);
    },
    authorization: ports.authorization,
    artifacts,
    clock: ports.clock,
    runId,
    agentId: 'main',
    ...(config.allowedExecutables === undefined
      ? {}
      : { allowedExecutables: [...config.allowedExecutables] }),
  });
  const workerRuntime = createWorkersForRun({
    composed,
    model: ports.model,
    clock: ports.clock,
    runId,
    scope: workScope,
    workspaceRoot: workspace.root,
    ...(config.chat ? { chat: config.chat } : {}),
    dataRoot: config.dataRoot,
    ...(config.systemPolicy === undefined ? {} : { systemPolicy: config.systemPolicy }),
    ...(config.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: config.modelTimeoutMs }),
    events: ports.events,
    signal: args.signal,
  });
  const dependencies: LoopDependencies = {
    ports: composed,
    model: ports.model,
    device,
    observer: ports.observer ?? {
      read: async ({ ledger }) => ({ anchors: [], ocr: [], ledger, ledgerDiff: [] }),
    },
    host: ports.host,
    ledger: composed.ledger,
    artifacts,
    hostPolicy: { allowedRoots: hostRoots, cwd: workspace.cwd },
    workspaceProbe: new FilesystemWorkspaceProbe(),
    context: composed.context,
    crossPlane: composed.tools,
    ...(ports.desktop?.resolveVisualAnchor
      ? { resolveVisualAnchor: ports.desktop.resolveVisualAnchor }
      : {}),
    workTools,
    ...(workerRuntime.workers === undefined ? {} : { workers: workerRuntime.workers }),
    memory,
    ...(args.planMode === undefined ? {} : { planMode: args.planMode }),
    ...(args.pluginHost === undefined ? {} : { pluginHost: args.pluginHost }),
    ...(ports.attachWindow === undefined && composed.attachWindow === undefined
      ? {}
      : { attachWindow: ports.attachWindow ?? composed.attachWindow }),
  };

  const options: LoopRunOptions = {
    signal: args.signal,
    runId,
    workspace,
    ...(resume === undefined ? {} : { resume }),
    ...(args.control === undefined ? {} : { control: args.control }),
    ...(config.history === undefined ? {} : { history: config.history }),
    ...(config.skill ? { skill: config.skill } : {}),
    ...(config.chat ? { chat: config.chat } : {}),
    ...(config.systemPolicy === undefined ? {} : { systemPolicy: config.systemPolicy }),
    ...(config.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: config.modelTimeoutMs }),
    ...(config.assertionTimeoutMs === undefined
      ? {}
      : { assertionTimeoutMs: config.assertionTimeoutMs }),
    ...(config.trajectoryLimit === undefined ? {} : { trajectoryLimit: config.trajectoryLimit }),
    ...(config.onProgress === undefined ? {} : { onProgress: config.onProgress }),
  };

  let result: LoopResult;
  try {
    const gui = config.guiWindow;
    if (gui) {
      const onLeaseChange = (leaseId: string | undefined) => {
        gui.update?.(leaseId === undefined ? undefined : composed.guiWindowForLease(leaseId));
      };
      let readLeaseId: string | undefined;
      if (gui.previous) {
        try {
          const targetId = await composed.targets.reidentifyWindow(gui.previous, args.signal);
          if (targetId) {
            const acquired = await composed.tools.acquireWindow(
              { targetId, mode: 'read' },
              args.signal,
            );
            readLeaseId = acquired.leaseId;
          }
        } catch (error) {
          if (args.signal.aborted || !(error instanceof CapyAgentError)) throw error;
          // A closed, replaced or unavailable window cannot block ordinary conversation.
        } finally {
          onLeaseChange(readLeaseId);
        }
      }
      options.guiWork = { readLeaseId, onLeaseChange };
    }
    result = await runLoop(dependencies, request, options);
  } finally {
    await workerRuntime.dispose().catch(() => undefined);
    await composed.dispose().catch(() => undefined);
    if (coordinator !== ports.desktop?.coordinator)
      await coordinator.close().catch(() => undefined);
  }
  return {
    result,
    request,
    workspace,
    tracePath: trace.filePath,
    checkpointRoot: join(config.dataRoot, 'checkpoints', runId),
  };
}

/* ------------------------------------------------------------------ recognizer */

/**
 * 本构建的显式空识别：只用于测试或 `--recognizer none`。它不冒充「画面上没有」，
 * 只是不做识别——OCR/模板/元素断言因此只能失败，像素断言与模型看图不受影响。
 */
export class NoRecognition implements Recognizer {
  async recognize(
    request: RecognitionRequest,
    _image: RecognitionImage,
    signal?: AbortSignal,
  ): Promise<RecognitionResult> {
    if (signal?.aborted === true) throw signal.reason;
    switch (request.kind) {
      case 'template':
        return { kind: 'template', hit: false, score: 0 };
      case 'ocr':
        return { kind: 'ocr', hit: false, candidates: [] };
      case 'feature':
        return { kind: 'feature', hit: false, count: 0 };
      case 'color':
        return { kind: 'color', hit: false, score: 0 };
    }
  }
}

export type RecognizerChoice = 'none' | 'maa';

/**
 * 组合根持有的识别运行时，运行结束（finally）必须 `dispose()`。
 * `templatesDir` / `ocrModelDir` 与实际加载结果由运行时自报，预检照着它打印。
 */
export type RecognizerRuntime = {
  readonly recognizer: Recognizer;
  readonly templateIds: readonly string[];
  readonly templatesDir: string;
  readonly ocrModelDir: string;
  readonly ocrReady: boolean;
  readonly ocrUnavailableDetail?: MaaOcrUnavailableDetail;
  readonly ocrUnavailableMessage?: string;
  dispose(): void;
};

export type RecognizerRuntimeFactory = (options: {
  readonly templatesDir: string;
  readonly ocrModelDir: string;
}) => Promise<RecognizerRuntime>;

export type CreateRecognizerOptions = {
  /** 数据根；模板目录优先取 `<dataRoot>/templates`（存在时）。 */
  readonly dataRoot?: string;
  readonly templatesDir?: string;
  readonly ocrModelDir?: string;
  /** 测试注入假运行时；缺省加载真实 Maa 运行时（会加载原生模块）。 */
  readonly runtimeFactory?: RecognizerRuntimeFactory;
};

/** `--dry-run` 与真实运行共用的识别就绪状态。 */
export type RecognitionSummary = {
  readonly choice: RecognizerChoice;
  /** `none` 时为 null：没有目录参与识别。 */
  readonly templatesDir: string | null;
  readonly templateIds: readonly string[];
  readonly ocrModelDir: string | null;
  readonly ocrReady: boolean;
  readonly ocrUnavailableDetail?: MaaOcrUnavailableDetail;
  readonly ocrUnavailableMessage?: string;
};

export type CreatedRecognizer = {
  readonly recognizer: Recognizer;
  readonly summary: RecognitionSummary;
  /** 幂等；释放 Tasker 与 Resource。 */
  dispose(): void;
};

export type RecognitionStatusLine = {
  readonly label: string;
  readonly value: string;
};

/**
 * 模板根优先级：显式选项 > `<dataRoot>/templates`（目录存在时）> `<cwd>/resources/templates`。
 * 数据根模板让 GUI/打包场景（cwd 不可写）也能加载用户模板；目录不存在时保持旧默认。
 * OCR 模型目录优先 `CAPYAGENT_OCR_MODELS`，否则 `<cwd>/resources/maa/ocr`。
 * 两者都按绝对路径交给运行时。
 */
export function resolveRecognitionDirs(
  options: {
    readonly templatesDir?: string;
    readonly ocrModelDir?: string;
    readonly dataRoot?: string;
  } = {},
): { readonly templatesDir: string; readonly ocrModelDir: string } {
  const dataTemplates =
    options.dataRoot === undefined ? undefined : resolve(options.dataRoot, 'templates');
  const templatesDir =
    options.templatesDir !== undefined
      ? resolve(options.templatesDir)
      : dataTemplates !== undefined && existsSync(dataTemplates)
        ? dataTemplates
        : resolve(join(process.cwd(), 'resources', 'templates'));
  const configured = options.ocrModelDir ?? process.env.CAPYAGENT_OCR_MODELS?.trim();
  const ocrModelDir = resolve(
    configured !== undefined && configured.length > 0
      ? configured
      : join(process.cwd(), 'resources', 'maa', 'ocr'),
  );
  return { templatesDir, ocrModelDir };
}

export async function createRecognizer(
  choice: RecognizerChoice,
  options: CreateRecognizerOptions = {},
): Promise<CreatedRecognizer> {
  if (choice === 'none') {
    return {
      recognizer: new NoRecognition(),
      summary: {
        choice: 'none',
        templatesDir: null,
        templateIds: [],
        ocrModelDir: null,
        ocrReady: false,
        ocrUnavailableMessage: 'recognizer is disabled for this run (--recognizer none)',
      },
      dispose: () => undefined,
    };
  }

  const dirs = resolveRecognitionDirs(options);
  const factory = options.runtimeFactory ?? createMaaRecognitionRuntime;
  const runtime = await factory(dirs);
  let disposed = false;
  return {
    recognizer: runtime.recognizer,
    summary: {
      choice: 'maa',
      templatesDir: runtime.templatesDir,
      templateIds: [...runtime.templateIds],
      ocrModelDir: runtime.ocrModelDir,
      ocrReady: runtime.ocrReady,
      ...(runtime.ocrUnavailableDetail === undefined
        ? {}
        : { ocrUnavailableDetail: runtime.ocrUnavailableDetail }),
      ...(runtime.ocrUnavailableMessage === undefined
        ? {}
        : { ocrUnavailableMessage: runtime.ocrUnavailableMessage }),
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      runtime.dispose();
    },
  };
}

/**
 * 真实运行前的能力检查：真实引擎的 OCR 模型必须已加载。
 * 缺失时抛 `DEVICE_RECOGNITION_MODEL_MISSING`，绝不静默退回 `none`。
 */
export function assertRecognitionReady(summary: RecognitionSummary): void {
  if (summary.choice === 'none') return;
  if (summary.ocrReady) return;
  throw new CapyAgentError(
    ERROR.DEVICE_RECOGNITION_MODEL_MISSING,
    summary.ocrUnavailableMessage ??
      `OCR model is not ready in ${summary.ocrModelDir ?? '(unknown directory)'}`,
    { detail: summary.ocrUnavailableDetail ?? 'ocr_model_missing' },
  );
}

/** `--dry-run` 的识别段落；与真实运行的摘要同源。 */
export function describeRecognition(summary: RecognitionSummary): readonly RecognitionStatusLine[] {
  return [
    { label: 'choice', value: summary.choice },
    { label: 'templatesDir', value: summary.templatesDir ?? '(not used)' },
    {
      label: 'templates',
      value:
        summary.templateIds.length === 0
          ? '0 registered'
          : `${summary.templateIds.length} registered: ${summary.templateIds.join(', ')}`,
    },
    { label: 'ocrModelDir', value: summary.ocrModelDir ?? '(not used)' },
    {
      label: 'ocr',
      value:
        summary.choice === 'none'
          ? 'not used (explicit none)'
          : summary.ocrReady
            ? 'ready'
            : `MISSING — ${summary.ocrUnavailableMessage ?? 'unknown reason'}`,
    },
    { label: 'choices', value: 'maa, none' },
  ];
}

/* ------------------------------------------------------------------- ports */

export type CliModelOptions = {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly apiKeyFile?: string;
  readonly modelId?: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
};

export type CliPortsOptions = {
  readonly dataRoot: string;
  readonly allowRoots: readonly string[];
  readonly executable: string;
  readonly model: CliModelOptions;
  readonly snapshot?: ConfigSnapshot;
  readonly events: EventSink;
  readonly clock: Clock;
  readonly unattended: boolean;
  readonly hostIntegrity: IntegrityLevel;
  readonly probeTargets: readonly ProbeTarget[];
  readonly gameProfileRef: GameProfileRef;
  /** 缺省 `maa`；`none` 只给测试或显式关闭识别。 */
  readonly recognizer?: RecognizerChoice;
  /** 覆盖数据根模板目录与默认 `<cwd>/resources/templates`。 */
  readonly templatesDir?: string;
  /** 覆盖 `CAPYAGENT_OCR_MODELS` 与默认 `<cwd>/resources/maa/ocr`。 */
  readonly ocrModelDir?: string;
  /** 测试注入假识别运行时；缺省加载真实 Maa 运行时。 */
  readonly recognitionRuntimeFactory?: RecognizerRuntimeFactory;
  /**
   * 设备端口不回报这两项，由组合根声明。缺省：
   * - `matched`：绑定按窗口句柄完成，设备层没有「按边界回退」的路径；
   * - `false`：探测帧由设备层正常截出（内容保护会让 FramePool 拿不到有效帧）。
   */
  readonly displayHandleResolution?: DisplayHandleResolution;
  readonly contentProtected?: boolean;
  /** record/replay 不需要模型端点；true 时端口对任何调用都报 MODEL_REQUEST_FAILED。 */
  readonly skipModel?: boolean;
  /** 值守时的确认回调；缺省表示没有人可问。 */
  readonly confirm?: (request: AuthorizationRequest) => Promise<boolean>;
  /**
   * 允许前台输入（`osClick` / `osKey`）。只有用户显式开启时才注入执行层授权；
   * 缺省/false 时执行层一律拒绝（`DEVICE_FOREGROUND_NOT_ALLOWED`）。
   */
  readonly foreground?: boolean;
};

export type CliModelSummary = {
  readonly endpointId: string;
  readonly modelId: string;
  readonly imageInput: boolean;
  readonly contextWindowTokens: number;
  readonly offered: string[];
};

export type CliPorts = {
  readonly ports: CompositionPorts;
  readonly model: CliModelSummary;
  readonly recognizer: RecognizerChoice;
  readonly recognition: RecognitionSummary;
  readonly close: () => Promise<void>;
};

function frameBytesReader(dataRoot: string): (ref: FrameRef) => Promise<Uint8Array | undefined> {
  return async (ref: FrameRef) => {
    try {
      const bytes = await readFile(join(dataRoot, 'frames', ref.relPath));
      return new Uint8Array(bytes);
    } catch {
      return undefined;
    }
  };
}

/** record/replay 的模型端口：任何调用都是运行缺陷，必须显式失败。 */
function exactCliAuthorizationGate(options: {
  readonly allowRoots: readonly string[];
  readonly unattended: boolean;
  readonly confirm?: ((request: AuthorizationRequest) => Promise<boolean>) | undefined;
}): AuthorizationGate {
  const confirm = options.confirm;
  return new EffectAuthorizationGate({
    mode: 'ask',
    scope: defaultScopeForRoots(options.allowRoots),
    unattended: options.unattended,
    ...(confirm === undefined
      ? {}
      : {
          confirm: async (prompt: AuthorizationPrompt): Promise<EffectDecision> => {
            const request: AuthorizationRequest = {
              runId: prompt.requester.runId,
              stepId: prompt.parent?.stepId ?? prompt.effectId,
              actionDigest: prompt.effectId,
              sideEffect: prompt.risk,
            };
            return (await confirm(request)) ? 'approve_once' : 'deny';
          },
        }),
  });
}

/** Lazy device facade: construction happens on the first real capability call. */
function lazyDevicePort(getDevice: () => DevicePort): DevicePort {
  let started: DevicePort | undefined;
  return new Proxy({} as DevicePort, {
    get(_target, property) {
      if (property === 'cancel') {
        return (reason: Parameters<DevicePort['cancel']>[0]): void => {
          if (started !== undefined) started.cancel(reason);
        };
      }
      if (started === undefined) started = getDevice();
      const value = Reflect.get(started as object, property, started);
      return typeof value === 'function' ? value.bind(started) : value;
    },
  });
}

function noModelPort(): ModelPort {
  const profile: ModelProfile = {
    id: 'deterministic',
    endpointId: 'none',
    modelId: 'none',
    credentialRef: 'none',
    capabilities: {
      imageInput: false,
      structuredOutput: 'text_only',
      portableSchema: false,
      contextWindowTokens: 1,
      maxOutputTokens: 1,
      streaming: false,
    },
  };
  const reject = (): Promise<never> =>
    Promise.reject(
      new CapyAgentError(ERROR.MODEL_REQUEST_FAILED, 'this run mode must never call a model'),
    );
  return { profile, act: reject, summarize: reject };
}

/** 真实端口装配。`--dry-run` 也会走这里的前半段（设备能力、模型列表）。 */
export async function createCliPorts(options: CliPortsOptions): Promise<CliPorts> {
  const recognizerChoice: RecognizerChoice = options.recognizer ?? 'maa';
  const recognition = await createRecognizer(recognizerChoice, {
    dataRoot: options.dataRoot,
    ...(options.templatesDir === undefined ? {} : { templatesDir: options.templatesDir }),
    ...(options.ocrModelDir === undefined ? {} : { ocrModelDir: options.ocrModelDir }),
    ...(options.recognitionRuntimeFactory === undefined
      ? {}
      : { runtimeFactory: options.recognitionRuntimeFactory }),
  });
  const recognizer = recognition.recognizer;
  const query = new Win32Query();
  // 探测的前后帧判定走真实断言求值器：识别类断言需要识别引擎，像素类不需要。
  const verifier = new StateChangeVerifier({
    evaluator: createAssertionEvaluator({ recognizer, clock: options.clock }),
  });
  const device = new WindowsDevice({ query, verifier });
  const policy: HostPolicy = {
    allowedRoots: [...options.allowRoots],
    allowedExecutables: [options.executable],
  };
  const host = new WindowsHost({
    policy,
    ...(options.foreground === true ? { foregroundConsent: () => true } : {}),
  });
  let runtime: ModelRuntime | undefined;
  let available: readonly ModelChoice[] = [];
  let choice: ModelChoice | undefined;
  try {
    runtime = options.skipModel === true ? undefined : await runtimeFor(options);
    available = runtime === undefined ? [] : await runtime.list({ excludeCredentialEcho: true });
    choice =
      runtime === undefined
        ? undefined
        : runtime.select(options.model.modelId ?? 'auto', available);
  } catch (error) {
    // 识别运行时已经加载了原生模块；模型端口装配失败不能把它留在进程里。
    recognition.dispose();
    throw error;
  }

  let callSeq = 0;
  const model =
    runtime === undefined || choice === undefined
      ? noModelPort()
      : new PiModelPort({
          runtime,
          choice,
          frameBytes: frameBytesReader(options.dataRoot),
          nextCallId: () => {
            callSeq += 1;
            return `cli-call-${callSeq}`;
          },
          ...(choice.inputPerMTok === null || choice.outputPerMTok === null
            ? {}
            : {
                pricing: {
                  inputPerMTok: choice.inputPerMTok,
                  outputPerMTok: choice.outputPerMTok,
                  ...(choice.cacheReadPerMTok === null
                    ? {}
                    : { cacheReadPerMTok: choice.cacheReadPerMTok }),
                  ...(choice.cacheWritePerMTok === null
                    ? {}
                    : { cacheWritePerMTok: choice.cacheWritePerMTok }),
                },
              }),
        });

  const cache = new MemoryProbeCacheStore();
  const displayHandleResolution = options.displayHandleResolution ?? 'matched';
  const contentProtected = options.contentProtected ?? false;
  const buildProbe = async (
    sessionQuery: Win32Query,
    sessionDevice: WindowsDevice,
    binding: WindowBinding,
  ): Promise<RuntimeProbe> => {
    const facts = await sessionQuery.query(binding.hwndHex);
    const gameIntegrity = facts?.integrity ?? null;
    if (gameIntegrity === null) {
      throw new Error(
        'cannot read the game process integrity level; the probe cache key and the ' +
          'elevation diagnosis both need it',
      );
    }
    const environment: ProbeEnvironment = {
      hostIntegrity: options.hostIntegrity,
      gameIntegrity,
      displayHandleResolution,
      contentProtected,
    };
    return new DeviceRuntimeProbe({
      device: sessionDevice,
      binding,
      gameProfileRef: options.gameProfileRef,
      probeTargets: options.probeTargets,
      cache,
      clock: options.clock,
      environment,
    });
  };
  const createDeviceSession = (): WorkerDeviceSession => {
    const sessionQuery = new Win32Query();
    const sessionVerifier = new StateChangeVerifier({
      evaluator: createAssertionEvaluator({ recognizer, clock: options.clock }),
    });
    const sessionDevice = new WindowsDevice({ query: sessionQuery, verifier: sessionVerifier });
    return {
      device: sessionDevice,
      createProbe: (binding) => buildProbe(sessionQuery, sessionDevice, binding),
    };
  };

  const ports: CompositionPorts = {
    device,
    host,
    model,
    recognizer,
    authorization: exactCliAuthorizationGate({
      allowRoots: options.allowRoots,
      unattended: options.unattended,
      ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
    }),
    probeCache: cache,
    clock: options.clock,
    events: options.events,
    createProbe: (binding) => buildProbe(query, device, binding),
    createDevice: createDeviceSession,
  };

  return {
    ports,
    model:
      runtime === undefined || choice === undefined
        ? {
            endpointId: '(none)',
            modelId: '(none)',
            imageInput: false,
            contextWindowTokens: 1,
            offered: [],
          }
        : {
            endpointId: runtime.config.endpointId,
            modelId: choice.id,
            imageInput: choice.imageInput,
            contextWindowTokens: choice.contextWindow,
            offered: available.map((entry) => entry.id),
          },
    recognizer: recognizerChoice,
    recognition: recognition.summary,
    close: async () => {
      try {
        await device.dispose();
      } finally {
        recognition.dispose();
      }
    },
  };
}

async function currentSnapshot(dataRoot: string, clock: Clock): Promise<ConfigSnapshot> {
  const authority = new ConfigAuthority(dataRoot, { clock });
  return authority.snapshot((await authority.read()).rev);
}

async function runtimeFor(options: CliPortsOptions | WorkPortsOptions): Promise<ModelRuntime> {
  if (options.snapshot) return createModelRuntimeFromSnapshot(options.snapshot);
  const { model, dataRoot, clock } = options;
  const baseUrl = model.baseUrl === undefined ? undefined : normalizeEndpointUrl(model.baseUrl);
  if (model.apiKey === undefined && model.apiKeyFile === undefined) {
    const sessionCredential = sessionCredentialFromEnv(process.env);
    const { vault } = await createCredentialVault({ dataRoot, backend: 'auto' });
    const authority = new ConfigAuthority(dataRoot, {
      clock,
      vault,
      actor: 'cli',
      ...(sessionCredential ? { sessionCredential } : {}),
    });
    const view = await authority.read();
    if (view.rev > 0 && (baseUrl === undefined || baseUrl === view.endpoint.baseUrl)) {
      return createModelRuntimeFromSnapshot(await authority.snapshot(view.rev));
    }
  }
  const apiKey = model.apiKeyFile === undefined ? model.apiKey : readApiKeyFile(model.apiKeyFile);
  return createModelRuntime({
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(model.modelId === undefined
      ? {}
      : { modelId: model.modelId, selection: model.modelId === 'auto' ? 'auto' : 'pinned' }),
    ...(model.contextWindowTokens === undefined
      ? {}
      : { contextWindowTokens: model.contextWindowTokens }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
  });
}

function readApiKeyFile(filePath: string): string {
  return readFileSync(filePath, 'utf8').trim();
}

/* ------------------------------------------------------------------ work ports */

export type WorkPortsOptions = {
  readonly dataRoot: string;
  readonly guiRun?: { runId: string; signal: AbortSignal };
  readonly allowRoots: readonly string[];
  /** Executables `launchApp` may start; empty means it is refused. */
  readonly allowedExecutables?: readonly string[];
  readonly model: CliModelOptions;
  readonly snapshot?: ConfigSnapshot;
  readonly events: EventSink;
  readonly clock: Clock;
  readonly unattended: boolean;
  /** 允许前台输入（`osClick` / `osKey`）；只有用户显式开启时才注入执行层授权。 */
  readonly foreground?: boolean;
  /** 值守时的确认回调；缺省表示没有人可问。 */
  readonly confirm?: (request: AuthorizationRequest) => Promise<boolean>;
  /**
   * 已有授权门（GUI 的授权卡）。给了就不再按 `unattended/confirm` 新建，
   * 危险动作仍逐次走同一个门。
   */
  readonly authorization?: AuthorizationGate;
  /** Unified plane: inject device/observer/assertions/attach port (tests or GUI). */
  readonly device?: DevicePort;
  /** Lazy device factory used when `device` is not injected; pure work never calls it. */
  readonly deviceFactory?: () => DevicePort;
  readonly observer?: ObservationPort;
  readonly assertions?: AssertionEvaluator;
  readonly probe?: RuntimeProbe;
  readonly attachWindow?: WindowAttachPort;
};

export type CreatedWorkPorts = {
  readonly ports: WorkPorts;
  readonly close?: () => Promise<void>;
  readonly model: CliModelSummary;
  /** Number of times the lazy device factory has been started (0 for pure work). */
  readonly deviceStarts: number;
};

function workDevices(options: WorkPortsOptions): {
  ports: Omit<WorkPorts, 'model' | 'clock' | 'events' | 'authorization'>;
  deviceStarts: number;
  close?: () => Promise<void>;
} {
  const workspaceRoot = options.allowRoots[0] ?? options.dataRoot;
  const policy: HostPolicy = {
    allowedRoots: [...options.allowRoots],
    cwd: workspaceRoot,
    allowedExecutables: [...(options.allowedExecutables ?? [])],
  };
  if (options.guiRun && process.platform === 'linux') {
    const host = createLinuxHost({ ...policy, workspaceRoot });
    const desktop = createChatDesktop(
      { signal: options.guiRun.signal, dataRoot: options.dataRoot, workspaceRoot },
      options.guiRun.runId,
      host,
      { retainGuiWindowIdentity: true },
    );
    // CLI chat's probe captures pixels. A GUI claim only establishes identity, never screen consent.
    const { probeFor: _probeFor, ...identityOnly } = desktop.options;
    return { ports: { host, desktop: identityOnly }, deviceStarts: 0, close: desktop.close };
  }
  const host = new WindowsHost({
    policy,
    ...(options.foreground === true ? { foregroundConsent: () => true } : {}),
  });
  if (options.guiRun) {
    // Share one read-only query host across discovery, claim-time checks and Maa binding.
    const query = new Win32Query();
    let device: WindowsDevice | undefined;
    return {
      ports: {
        host,
        desktop: {
          deviceFactory: () => (device ??= new WindowsDevice({ query })),
          assertActiveBinding(binding) {
            if (!device) throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, '窗口尚未绑定');
            device.assertActiveBinding(binding);
          },
          disposeDevice: false,
          async windowDetails(hwndHex) {
            const facts = await query.query(hwndHex);
            if (!facts?.exists || !facts.processStartedAt || !facts.desktopId) return null;
            return {
              hwndHex,
              pid: facts.pid,
              processStartedAt: facts.processStartedAt,
              desktopId: facts.desktopId,
              executablePath: facts.exePath,
              className: facts.className,
              clientArea: facts.clientArea,
              dpi: facts.dpi,
              title: facts.title,
              ...(facts.processName === null ? {} : { processName: facts.processName }),
            };
          },
        },
      },
      get deviceStarts() {
        return device ? 1 : 0;
      },
      async close() {
        if (device) await device.dispose();
        else await query.close();
      },
    };
  }
  // Unified plane (T12): the desktop device is lazy. Pure terminal/file work
  // never starts it; a target/window/input call starts it exactly once.
  let startedDevice: DevicePort | undefined = options.device;
  let deviceStarts = 0;
  const getDevice = (): DevicePort => {
    if (startedDevice === undefined) {
      startedDevice = (options.deviceFactory ?? (() => new WindowsDevice()))();
      deviceStarts += 1;
    }
    return startedDevice;
  };
  const device = lazyDevicePort(getDevice);
  const recognizer = new NoRecognition();
  const observer =
    options.observer ??
    new AppObserver({ recognizer, ledger: new AssertionLedgerWriter(options.clock) });
  const assertions =
    options.assertions ?? createAssertionEvaluator({ recognizer, clock: options.clock });
  const attachWindow =
    options.attachWindow ??
    createTargetAttachPort({
      device,
      host,
      gameProfileRef: {
        id: 'work-target',
        version: '0.0.0',
        contentHash: '0'.repeat(64),
      },
      ...(options.allowedExecutables === undefined
        ? {}
        : { allowedExecutables: options.allowedExecutables }),
      clock: options.clock,
    });
  return {
    ports: {
      host,
      device,
      observer,
      assertions,
      recognizer,
      ...(options.probe === undefined ? {} : { probe: options.probe }),
      attachWindow,
    },
    get deviceStarts() {
      return deviceStarts;
    },
  };
}

export async function createWorkPorts(options: WorkPortsOptions): Promise<CreatedWorkPorts> {
  const runtime = await runtimeFor(options);
  const available = await runtime.list({ excludeCredentialEcho: true });
  const choice = runtime.select(options.model.modelId ?? 'auto', available);
  const frames = options.guiRun && liveWindowFrames();
  let callSeq = 0;
  const model = new PiModelPort({
    runtime,
    choice,
    frameBytes: frames?.frameBytes ?? frameBytesReader(options.dataRoot),
    leaseBoundFrames: frames !== undefined,
    nextCallId: () => {
      callSeq += 1;
      return `work-call-${callSeq}`;
    },
    ...(choice.inputPerMTok === null || choice.outputPerMTok === null
      ? {}
      : {
          pricing: {
            inputPerMTok: choice.inputPerMTok,
            outputPerMTok: choice.outputPerMTok,
            ...(choice.cacheReadPerMTok === null
              ? {}
              : { cacheReadPerMTok: choice.cacheReadPerMTok }),
            ...(choice.cacheWritePerMTok === null
              ? {}
              : { cacheWritePerMTok: choice.cacheWritePerMTok }),
          },
        }),
  });
  const devices = workDevices(options);
  return {
    ...(devices.close === undefined
      ? {}
      : {
          close: async () => {
            frames?.clear();
            await devices.close?.();
          },
        }),
    ports: {
      ...devices.ports,
      ...(frames
        ? { desktop: { ...devices.ports.desktop, onObservedFrame: frames.onObservedFrame } }
        : {}),
      model,
      authorization:
        options.authorization ??
        exactCliAuthorizationGate({
          allowRoots: options.allowRoots,
          unattended: options.unattended,
          ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
        }),
      clock: options.clock,
      events: options.events,
    },
    model: {
      endpointId: runtime.config.endpointId,
      modelId: choice.id,
      imageInput: choice.imageInput,
      contextWindowTokens: choice.contextWindow,
      offered: available.map((entry) => entry.id),
    },
    get deviceStarts() {
      return devices.deviceStarts;
    },
  };
}

export function preflightKeyHash(args: {
  binding: WindowBinding;
  gameProfileRef: GameProfileRef;
  capabilities: ReturnType<DevicePort['capabilities']>;
  environment: ProbeEnvironment;
}): string {
  return probeCacheKeyHash(
    buildProbeCacheKey({
      binding: args.binding,
      gameProfileRef: args.gameProfileRef,
      capabilities: args.capabilities,
      environment: args.environment,
    }),
  );
}
