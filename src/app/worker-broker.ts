import { createHash } from 'node:crypto';
import type { RelPoint } from '../contracts/common.js';
import type {
  DevicePort,
  Frame,
  InputDispatchResult,
  InputMode,
  WindowBinding,
} from '../contracts/device.js';
import { CAPYAGENT_TOOL_VERSION, type Effect, effectSchema } from '../contracts/effect.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { GameProfileRef } from '../contracts/game.js';
import type { HostPort } from '../contracts/host.js';
import {
  type ActOutput,
  type AgentAction,
  EMPTY_HISTORY_LAYER,
  type ModelAttemptLedger,
  type ModelPort,
  TOOL_NAMES,
  type ToolName,
  type TrajectoryLayer,
} from '../contracts/model.js';
import type { Recognizer } from '../contracts/recognition.js';
import type { RunRequest } from '../contracts/run.js';
import type { WindowKey } from '../contracts/run-context.js';
import type {
  WorkerDecision,
  WorkerEffectResult,
  WorkerGrant,
  WorkerHistoryEntry,
  WorkerRef,
} from '../contracts/worker.js';
import { assembleDecisionPackage, sanitizeSummaryText } from '../core/loop/context.js';
import {
  effectResourceOf,
  effectTargetOf,
  type LoopRunOptions,
  resolveTapPoint,
} from '../core/loop/loop.js';
import { kindRiskFloor, maxRisk, stableStringify } from '../core/loop/policy.js';
import type { AuthorizationGate, Clock, RuntimeProbe } from '../core/loop/ports.js';
import { markOtelToolSpanFailed, withOtelSpan } from '../core/trace/otel.js';
import { AssertionLedgerWriter } from './ledger-update.js';
import { AppObserver } from './observer.js';
import type { WorkerBroker, WorkerPool } from './worker-pool.js';

export type WorkerDeviceSession = {
  readonly device: DevicePort;
  readonly createProbe: (binding: WindowBinding) => Promise<RuntimeProbe>;
};

export type ProductionWorkerBrokerOptions = {
  readonly chat?: LoopRunOptions['chat'];
  readonly model: ModelPort;
  readonly host?: HostPort;
  readonly authorization: AuthorizationGate;
  readonly clock: Clock;
  readonly runId: string;
  readonly parentAgentId: string;
  readonly workspaceRoot?: string;
  readonly systemPolicy?: string;
  readonly modelTimeoutMs?: number;
  readonly getPool: () => WorkerPool | undefined;
  /** Fresh device binding + probe factory for worker-owned device effects (T20). */
  readonly createDevice?: () => WorkerDeviceSession;
  readonly gameProfileRef?: GameProfileRef;
  readonly recognizer?: Recognizer;
  readonly probeRequest?: (bindingId: string) => RunRequest;
  readonly resolveWindowTarget?: (windowId: string) => WindowKey | undefined;
};

type PendingEffect = {
  readonly action: AgentAction;
  readonly attemptIds: readonly string[];
  readonly actionKind: ToolName;
};

type EffectReceipt = { summary: string; errorCode?: string };

function digestOf(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function effectKey(effect: Pick<Effect, 'kind' | 'resource' | 'normalizedArgsHash'>): string {
  return `${effect.kind}\u0000${effect.resource}\u0000${effect.normalizedArgsHash}`;
}

function isToolName(value: string): value is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): string {
  return error instanceof CapyAgentError ? error.code : 'worker_effect_failed';
}

function trajectoryOf(
  history: readonly WorkerHistoryEntry[],
  actionKinds: ReadonlyMap<string, ToolName>,
): TrajectoryLayer {
  return {
    steps: history.map((entry) => ({
      stepId: `worker-step-${entry.step}`,
      seq: entry.step,
      actionKind: actionKinds.get(entry.effectId ?? '') ?? 'done',
      result: entry.ok ? 'success' : 'failed',
      brief: entry.summary.slice(0, 400),
      evidence: [...entry.evidenceRefs],
    })),
    summaries: [],
  };
}

function buildEffect(
  action: AgentAction,
  worker: WorkerRef,
  grant: WorkerGrant,
  step: number,
  workspaceRoot: string | undefined,
  now: number,
  preview?: string,
): Effect {
  const digest = digestOf(action);
  const risk = maxRisk(action.sideEffect, kindRiskFloor(action.kind));
  const isDeviceAction = !isHostActionKind(action.kind);
  const windowId = isDeviceAction ? grant.windows[0]?.windowId : undefined;
  const resource = windowId === undefined ? effectResourceOf(action) : `window:${windowId}`;
  return effectSchema.parse({
    id: `eff-${worker.agentId}-${step}-${digest.slice(0, 12)}`,
    runId: worker.runId,
    agentId: worker.agentId,
    stepId: `worker-step-${step}`,
    kind: action.kind,
    resource,
    normalizedArgsHash: digest,
    scopeRev: grant.scope.rev,
    risk,
    expiresAt: new Date(now + 60_000).toISOString(),
    ...(workspaceRoot === undefined ? {} : { workspace: workspaceRoot }),
    toolVersion: CAPYAGENT_TOOL_VERSION,
    intent: action.reason,
    target: windowId === undefined ? effectTargetOf(action) : `window:${windowId}`,
    ...(preview === undefined ? {} : { preview }),
    reversible: risk === 'readOnly' || risk === 'reversible',
  });
}

function isHostActionKind(kind: string): boolean {
  return (
    kind === 'launchApp' ||
    kind === 'shell' ||
    kind === 'readFile' ||
    kind === 'writeFile' ||
    kind === 'applyPatch' ||
    kind === 'deletePath' ||
    kind === 'movePath' ||
    kind === 'makeDir' ||
    kind === 'searchFiles' ||
    kind === 'listDir' ||
    kind === 'osClick' ||
    kind === 'osKey' ||
    kind === 'clipboardRead' ||
    kind === 'clipboardWrite'
  );
}

async function executeHostAction(
  host: HostPort | undefined,
  action: AgentAction,
  signal?: AbortSignal,
): Promise<EffectReceipt> {
  if (host === undefined) {
    throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'host port is not wired', {
      detail: 'workspace_unavailable',
    });
  }
  switch (action.kind) {
    case 'readFile': {
      const result = await host.readFile({
        path: action.path,
        ...(action.maxBytes === undefined ? {} : { maxBytes: action.maxBytes }),
        ...(action.offset === undefined ? {} : { offset: action.offset }),
        ...(action.limit === undefined ? {} : { limit: action.limit }),
      });
      const text = result.content.slice(0, 8_000);
      return {
        summary: `read ${action.path} (${result.size}B): ${text}${result.content.length > 8_000 ? '…' : ''}`,
      };
    }
    case 'writeFile': {
      await host.writeFile({
        ...(signal ? { signal } : {}),
        path: action.path,
        content: action.content,
        ...(action.encoding === undefined ? {} : { encoding: action.encoding }),
      });
      return { summary: `wrote ${action.path} (${Buffer.byteLength(action.content, 'utf8')}B)` };
    }
    case 'applyPatch': {
      await host.applyPatch({
        ...(signal ? { signal } : {}),
        path: action.path,
        oldText: action.oldText,
        newText: action.newText,
        ...(action.replaceAll === undefined ? {} : { replaceAll: action.replaceAll }),
      });
      return { summary: `patched ${action.path}` };
    }
    case 'deletePath': {
      await host.deletePath({ path: action.path, ...(signal ? { signal } : {}) });
      return { summary: `deleted ${action.path}` };
    }
    case 'movePath': {
      await host.movePath({ from: action.from, to: action.to, ...(signal ? { signal } : {}) });
      return { summary: `moved ${action.from} -> ${action.to}` };
    }
    case 'makeDir': {
      await host.makeDir({ path: action.path, ...(signal ? { signal } : {}) });
      return { summary: `created directory ${action.path}` };
    }
    case 'searchFiles': {
      const result = await host.searchFiles({
        path: action.path,
        ...(action.glob === undefined ? {} : { glob: action.glob }),
        ...(action.pattern === undefined ? {} : { pattern: action.pattern }),
        ...(action.maxResults === undefined ? {} : { maxResults: action.maxResults }),
      });
      return { summary: JSON.stringify(result).slice(0, 8_000) };
    }
    case 'listDir': {
      const result = await host.listDir({
        path: action.path,
        ...(action.maxEntries === undefined ? {} : { maxEntries: action.maxEntries }),
      });
      return { summary: JSON.stringify(result).slice(0, 8_000) };
    }
    case 'launchApp': {
      const result = await host.launch({
        executable: action.executable,
        ...(signal ? { signal } : {}),
        ...(action.args === undefined ? {} : { args: action.args }),
        ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
      });
      return { summary: `launched ${result.executable} pid=${result.pid ?? 'unknown'}` };
    }
    case 'shell': {
      const result = await host.runShell({
        ...(signal ? { signal } : {}),
        command: action.command,
        ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
        ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
      });
      const failed = result.timedOut || result.exitCode !== 0;
      if (failed) markOtelToolSpanFailed();
      const summary = JSON.stringify(result).slice(0, 8_000);
      return signal && failed
        ? { summary: `子代理命令失败：${summary}`, errorCode: 'worker_effect_failed' }
        : { summary };
    }
    case 'osClick': {
      await host.osClick({
        x: action.x,
        y: action.y,
        ...(action.button === undefined ? {} : { button: action.button }),
      });
      return { summary: `clicked ${action.x},${action.y}` };
    }
    case 'osKey': {
      await host.osKey({ keys: action.keys });
      return { summary: `keys=${action.keys.join('+')}` };
    }
    case 'clipboardRead': {
      const text = await host.clipboardRead();
      return { summary: text.slice(-4_000) };
    }
    case 'clipboardWrite': {
      await host.clipboardWrite({ text: action.text });
      return { summary: `clipboard wrote ${action.text.length} chars` };
    }
    default:
      return {
        summary: `worker effect ${action.kind} is not supported by the parent broker`,
      };
  }
}

function sameBindingWindow(binding: WindowBinding, key: WindowKey): boolean {
  return (
    binding.hwndHex.toLowerCase() === key.hwndHex.toLowerCase() &&
    binding.pid === key.pid &&
    (key.processStartedAt === undefined ||
      binding.processStartedAt === undefined ||
      binding.processStartedAt === key.processStartedAt)
  );
}

async function resolveWorkerPoint(args: {
  readonly frame: Frame;
  readonly target: Parameters<typeof resolveTapPoint>[0];
  readonly recognizer: Recognizer | undefined;
  readonly clock: Clock;
  readonly signal: AbortSignal;
}): Promise<RelPoint> {
  const { target } = args;
  if (target.strategy === 'normalized' || target.strategy === 'fixed') {
    return { x: target.x, y: target.y };
  }
  if (args.recognizer === undefined) {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'worker target anchors require a recognizer',
      { detail: 'worker_anchor_unavailable' },
    );
  }
  const observer = new AppObserver({
    recognizer: args.recognizer,
    ledger: new AssertionLedgerWriter(args.clock),
    clock: args.clock,
  });
  const read = await observer.read({
    frame: args.frame,
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    signal: args.signal,
  });
  const resolved = resolveTapPoint(target, read.anchors);
  if (resolved.kind !== 'point') {
    throw new CapyAgentError(
      ERROR.MODEL_ACTION_INVALID,
      `worker target anchor could not be resolved (${resolved.kind})`,
      { detail: `worker_anchor_${resolved.kind}` },
    );
  }
  return resolved.point;
}

async function executeDeviceAction(args: {
  readonly options: ProductionWorkerBrokerOptions;
  readonly grant: WorkerGrant;
  readonly action: AgentAction;
  readonly signal: AbortSignal;
  readonly inputModeFor: (
    windowId: string,
    session: WorkerDeviceSession,
    binding: WindowBinding,
    signal: AbortSignal,
  ) => Promise<InputMode>;
}): Promise<{ summary: string }> {
  const { options, grant, action, signal } = args;
  const windowId = grant.windows[0]?.windowId;
  if (windowId === undefined) {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'worker has no granted window for a device effect',
      { detail: 'worker_effect_unsupported' },
    );
  }
  if (
    options.createDevice === undefined ||
    options.gameProfileRef === undefined ||
    options.probeRequest === undefined ||
    options.resolveWindowTarget === undefined
  ) {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'worker device execution is not wired',
      { detail: 'worker_device_unavailable' },
    );
  }
  const windowKey = options.resolveWindowTarget(windowId);
  if (windowKey === undefined) {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      `worker window ${windowId} is not registered`,
      { detail: 'worker_window_unavailable' },
    );
  }
  const session = options.createDevice();
  const device = session.device;
  try {
    const binding = await device.bind({
      gameProfileRef: options.gameProfileRef,
      hwndHex: windowKey.hwndHex,
    });
    if (!sameBindingWindow(binding, windowKey)) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'worker device binding does not match the granted window',
      );
    }
    const mode = await args.inputModeFor(windowId, session, binding, signal);
    const frame = await device.screenshot({ signal });
    let result: InputDispatchResult;
    switch (action.kind) {
      case 'tap': {
        const point = await resolveWorkerPoint({
          frame,
          target: action.target,
          recognizer: options.recognizer,
          clock: options.clock,
          signal,
        });
        result = await device.click(point, {
          mode,
          signal,
          ...(action.button ? { button: action.button } : {}),
          ...(action.count ? { count: action.count } : {}),
        });
        break;
      }
      case 'key':
        result = await device.key([...action.keys], { mode, signal });
        break;
      case 'drag': {
        const from = await resolveWorkerPoint({
          frame,
          target: action.from,
          recognizer: options.recognizer,
          clock: options.clock,
          signal,
        });
        const to = await resolveWorkerPoint({
          frame,
          target: action.to,
          recognizer: options.recognizer,
          clock: options.clock,
          signal,
        });
        result = await device.drag(from, to, {
          mode,
          signal,
          ...(action.button ? { button: action.button } : {}),
          ...(action.durationMs === undefined ? {} : { durationMs: action.durationMs }),
        });
        break;
      }
      default:
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          `worker effect ${action.kind} is not supported by the parent broker`,
          { detail: 'worker_effect_unsupported' },
        );
    }
    if (!result.dispatched) {
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        `worker input ${action.kind} was not dispatched (${result.outcome})`,
      );
    }
    return { summary: `${action.kind} ${result.outcome}` };
  } finally {
    const closable = device as unknown as { dispose?: () => Promise<void> };
    if (typeof closable.dispose === 'function') {
      await closable.dispose().catch(() => undefined);
    }
  }
}

export function createProductionWorkerBroker(options: ProductionWorkerBrokerOptions): WorkerBroker {
  const pending = new Map<string, PendingEffect[]>();
  const actionKinds = new Map<string, ToolName>();
  const inputModes = new Map<string, Promise<InputMode>>();
  const inputModeFor = (
    windowId: string,
    session: WorkerDeviceSession,
    binding: WindowBinding,
    signal: AbortSignal,
  ): Promise<InputMode> => {
    const existing = inputModes.get(windowId);
    if (existing !== undefined) return existing;
    const pendingMode = (async () => {
      if (options.probeRequest === undefined) {
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          'worker probe request is not wired',
          {
            detail: 'worker_device_unavailable',
          },
        );
      }
      const probe = await session.createProbe(binding);
      const outcome = await probe.run({ request: options.probeRequest(binding.bindingId), signal });
      return outcome.inputMode;
    })();
    inputModes.set(windowId, pendingMode);
    void pendingMode.catch(() => {
      inputModes.delete(windowId);
    });
    return pendingMode;
  };

  const workerAttemptLedger = (worker: WorkerRef): ModelAttemptLedger => ({
    async reserve(ref, ceiling) {
      const pool = options.getPool();
      if (pool === undefined) {
        throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'worker broker is not available');
      }
      return pool.reserveWorkerAttempt(worker.agentId, ref, ceiling, options.model.profile.modelId);
    },
    async settle(attemptId, outcome) {
      const pool = options.getPool();
      if (pool === undefined) {
        throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'worker broker is not available');
      }
      return pool.settleWorkerAttempt(worker.agentId, attemptId, outcome);
    },
  });

  const decide = async (input: {
    worker: WorkerRef;
    grant: WorkerGrant;
    goal: string;
    step: number;
    history: readonly WorkerHistoryEntry[];
    signal: AbortSignal;
  }): Promise<WorkerDecision> => {
    const { worker, grant, goal, step, history, signal } = input;
    const tools = grant.tools.filter(isToolName);
    if (options.chat && !tools.includes('done')) tools.push('done');
    const systemPolicy =
      options.systemPolicy ??
      'You are a subagent. Use only the granted tools and return one structured action per step.';
    const trajectory = trajectoryOf(history, actionKinds);
    const packageResult = assembleDecisionPackage({
      budget: {
        contextWindowTokens: options.model.profile.capabilities.contextWindowTokens,
        maxOutputTokens: options.model.profile.capabilities.maxOutputTokens,
      },
      constraints: {
        systemPolicy,
        dangerousElements: [],
        tools,
      },
      goal: {
        goalText: goal,
        taskGoalType: 'work',
        goalAssertions: [],
        authorizations: [],
      },
      skill: { sections: [] },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      latest: {
        frame: null,
        anchors: [],
        ocr: [],
        assertions: [],
        capturedAt: new Date(options.clock.now()).toISOString(),
      },
      sessionHistory: EMPTY_HISTORY_LAYER,
      trajectory,
    });
    const output: ActOutput = await withOtelSpan('act', () =>
      options.model.act(
        {
          mode: 'work',
          package: packageResult.package,
          tools,
        },
        {
          signal,
          timeoutMs: options.modelTimeoutMs ?? 120_000,
          parseRetries: 1,
          sessionId: worker.runId,
          accounting: {
            ledger: workerAttemptLedger(worker),
            ref: {
              requestId: `worker-${worker.agentId}-step-${step}`,
              runId: worker.runId,
              agentId: worker.agentId,
              stepId: `worker-step-${step}`,
            },
            purpose: 'act',
            ceiling: (estimate) => ({
              maxInputTokens: Math.max(0, Math.ceil(estimate.inputTokens)),
              maxOutputTokens: Math.max(
                0,
                Math.ceil(options.model.profile.capabilities.maxOutputTokens),
              ),
            }),
            usageRelation: 'exclusive',
            costSource: 'pricing',
            modelVersion: options.model.profile.modelId,
          },
        },
      ),
    );
    const action = output.action;
    if (action.kind === 'done') {
      return {
        kind: 'done',
        summary: action.reason,
        evidenceRefs: [],
        unresolved: [],
      };
    }
    const effect = buildEffect(
      action,
      worker,
      grant,
      step,
      options.workspaceRoot,
      options.clock.now(),
      options.chat?.preview(action),
    );
    const key = effectKey(effect);
    const attemptIds = output.attemptId === undefined ? [] : [output.attemptId];
    const queue = pending.get(key) ?? [];
    queue.push({ action, attemptIds, actionKind: action.kind });
    pending.set(key, queue);
    actionKinds.set(effect.id, action.kind);
    return { kind: 'effect', effect };
  };

  const executeEffect = async (input: {
    worker: WorkerRef;
    grant: WorkerGrant;
    effect: Effect;
    step: number;
    signal: AbortSignal;
  }): Promise<WorkerEffectResult> => {
    const { worker, grant, effect, step, signal } = input;
    const key = effectKey(effect);
    const queue = pending.get(key);
    const chosen = queue?.shift();
    if (queue !== undefined && queue.length === 0) pending.delete(key);
    if (chosen === undefined) {
      return {
        ok: false,
        summary: `worker effect ${effect.kind} was not proposed by the parent broker`,
        evidenceRefs: [],
        attemptIds: [],
        errorCode: 'worker_effect_unmatched',
      };
    }
    const attemptIds = [...chosen.attemptIds];
    const deviceAction =
      chosen.action.kind === 'tap' || chosen.action.kind === 'key' || chosen.action.kind === 'drag';
    if (!isHostActionKind(chosen.action.kind) && !deviceAction) {
      return {
        ok: false,
        summary: `worker effect ${chosen.action.kind} is not supported by the parent broker`,
        evidenceRefs: [],
        attemptIds,
        errorCode: 'worker_effect_unsupported',
      };
    }
    const authorization = options.authorization;
    const journal = effect.risk !== 'readOnly' ? options.chat?.journal : undefined;
    const at = () => new Date(options.clock.now()).toISOString();
    try {
      const decision =
        typeof authorization.authorizeEffect === 'function'
          ? await authorization.authorizeEffect(effect, signal)
          : await authorization.request({
              runId: effect.runId,
              stepId: effect.stepId,
              actionDigest: effect.normalizedArgsHash,
              sideEffect: effect.risk,
            });
      if (!decision.granted) {
        return {
          ok: false,
          summary: `authorization denied (${decision.reason ?? 'denied'})`,
          evidenceRefs: [],
          attemptIds,
          errorCode: decision.reason ?? ERROR.AUTHORIZATION_REQUIRED,
        };
      }
      if (options.chat && (!decision.grantId || !authorization.consumeEffect))
        throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '子代理缺少一次性授权');
      if (journal) {
        await journal.recordIntent({
          runId: worker.runId,
          actionId: effect.id,
          stepId: effect.stepId,
          actionDigest: effect.normalizedArgsHash,
          intent: `${worker.agentId}:${chosen.action.kind}`,
          sideEffect: effect.risk,
          recordedAt: at(),
        });
        await journal.recordDispatch(worker.runId, effect.id, 'dispatching', { recordedAt: at() });
      }
      try {
        if (options.chat) signal.throwIfAborted();
        if (decision.grantId !== undefined && typeof authorization.consumeEffect === 'function') {
          authorization.consumeEffect(decision.grantId, effect);
        }
      } catch (error) {
        await journal?.recordDispatch(worker.runId, effect.id, 'not_sent', { recordedAt: at() });
        throw error;
      }
      let result: EffectReceipt;
      try {
        result = isHostActionKind(chosen.action.kind)
          ? await executeHostAction(options.host, chosen.action, options.chat ? signal : undefined)
          : await executeDeviceAction({
              options,
              grant,
              action: chosen.action,
              signal,
              inputModeFor,
            });
      } catch (error) {
        await journal?.recordDispatch(worker.runId, effect.id, 'unknown', { recordedAt: at() });
        throw error;
      }
      const { errorCode, summary } = result;
      const ok = errorCode === undefined;
      if (journal) {
        await journal.recordDispatch(worker.runId, effect.id, 'sent', { recordedAt: at() });
        await journal.recordVerification(worker.runId, effect.id, {
          passed: ok,
          assertions: [],
          recordedAt: at(),
        });
      }
      return {
        ok,
        summary: options.chat
          ? sanitizeSummaryText(summary).text || (ok ? '[redacted]' : '子代理工具错误')
          : summary,
        evidenceRefs: ok ? [{ traceId: worker.traceId, stepId: `worker-step-${step}` }] : [],
        attemptIds,
        ...(errorCode === undefined ? {} : { errorCode }),
      };
    } catch (error) {
      return {
        ok: false,
        summary: options.chat
          ? sanitizeSummaryText(messageOf(error)).text || '子代理工具错误'
          : messageOf(error),
        evidenceRefs: [],
        attemptIds,
        errorCode: codeOf(error),
      };
    }
  };

  return { decide, executeEffect };
}
