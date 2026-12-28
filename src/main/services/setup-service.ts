import { randomUUID } from 'node:crypto';
import type { ConfigAuthority, ConfigPatch } from '../../app/config-authority.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { Receipt, Scope } from '../../contracts/execution.js';
import type {
  Intent,
  LaunchEffect,
  TargetCandidate,
  TargetResolution,
  TargetSource,
} from '../../contracts/run-context.js';
import type { ConfigView, PermissionMode } from '../../core/store/settings-store.js';
import {
  checkDiscoveryBaseUrl,
  type Discovery,
  type DiscoveryAction,
  type DiscoveryErrorCode,
  type DiscoveryStatus,
  discoverModels as discoverModelsFromEndpoint,
  type ModelChoiceView,
  type ModelProbeUsage,
  revokeModelCredential,
} from '../../model/discovery.js';

/**
 * T15 setup service: connect credentials -> inspect models/targets -> confirm scope.
 *
 * The renderer never supplies authority, sender identity or a permanent binding.
 * `inspect` only holds a T05 short-lived credential handle and starts a job; the
 * job's findings are pushed through `capability:event` as `{jobId, revision,
 * phase, findings, errors}`. Stale jobs (address/key/config revision changed,
 * another inspect, window closed, unmount) are aborted and their late results
 * discarded (RF1). `confirm` commits only the same sender window, config
 * revision and discovery result. `cancel` destroys the staged handle and never
 * writes config; no permanent window binding is ever returned.
 */

export const SETUP_PHASES = [
  'starting',
  'discovering_models',
  'discovering_targets',
  'probing',
  'ready',
  'failed',
  'cancelled',
] as const;
export type SetupPhase = (typeof SETUP_PHASES)[number];

export type SetupError = {
  readonly code: string;
  readonly message: string;
  readonly actions?: readonly DiscoveryAction[];
};

export type SetupFindingProbe = {
  readonly status: 'verified' | 'failed' | 'unverified';
  readonly ok: boolean;
  readonly modelId?: string;
  readonly requestId?: string;
  readonly costUsd?: number | null;
  readonly usage?: ModelProbeUsage;
  readonly errorCode?: DiscoveryErrorCode;
  readonly message?: string;
  readonly actions?: readonly DiscoveryAction[];
};

export type SetupTargetFinding = {
  readonly status: 'resolved' | 'ambiguous' | 'missing' | 'pending_intent';
  readonly candidates: readonly TargetCandidate[];
  readonly selected?: TargetCandidate;
  readonly reason?: string;
  readonly source?: TargetSource;
  readonly launchEffect?: LaunchEffect;
  /** Semantic clarification only; never a pid/hwnd form. */
  readonly clarification?: string;
};

export type SetupCapabilityKind = 'capture' | 'recognition' | 'input' | 'evidence';
export type SetupCapabilityStatus = 'verified' | 'unverified' | 'unknown' | 'failed';
export type SetupCapabilityFinding = {
  readonly kind: SetupCapabilityKind;
  readonly status: SetupCapabilityStatus;
  readonly source: 'measured' | 'reported' | 'unknown' | 'none';
  readonly detail?: string;
};

export type SetupFindings = {
  readonly models: readonly ModelChoiceView[];
  readonly recommendedId?: string;
  readonly reasons?: readonly string[];
  readonly status?: DiscoveryStatus;
  readonly catalogReadable?: boolean;
  readonly usable?: boolean;
  readonly probe?: SetupFindingProbe;
  readonly target?: SetupTargetFinding;
  readonly capabilities?: readonly SetupCapabilityFinding[];
  readonly intent?: Intent;
};

export type SetupCapabilityEvent = {
  readonly jobId: string;
  readonly revision: number;
  readonly phase: SetupPhase;
  readonly findings: SetupFindings;
  readonly errors: readonly SetupError[];
};

export type SetupInspectRequest = {
  readonly credentialId: string;
  readonly baseUrl: string;
  readonly intent?: Intent;
  readonly revision: number;
  readonly configRev: number;
  readonly probe?: boolean;
  readonly probeModelId?: string;
};

export type SetupInspectResponse = { readonly jobId: string };

export type SetupConfirmRequest = {
  readonly jobId: string;
  readonly revision: number;
  readonly modelId: string;
  readonly selection: 'auto' | 'pinned';
  readonly scope: Scope;
  readonly intent: Intent;
};

export type SetupCancelRequest = { readonly jobId: string };

export type SetupDiscoverInput = {
  readonly baseUrl: string;
  readonly endpointId: string;
  readonly credentialId: string;
  readonly revision: number;
  readonly senderId: string;
  readonly probe?: boolean;
  readonly probeModelId?: string;
};

export type SetupServiceOptions = {
  readonly authority: Pick<ConfigAuthority, 'read' | 'save'>;
  readonly emit: (event: SetupCapabilityEvent) => void;
  readonly discoverModels?: (input: SetupDiscoverInput, signal: AbortSignal) => Promise<Discovery>;
  readonly inspectTargets?: (
    intent: Intent | undefined,
    signal: AbortSignal,
  ) => Promise<TargetResolution>;
  readonly inspectCapabilities?: (
    args: { readonly intent: Intent | undefined; readonly target: SetupTargetFinding },
    signal: AbortSignal,
  ) => Promise<readonly SetupCapabilityFinding[]>;
  readonly revokeCredential?: (credentialId: string) => void;
  readonly idFactory?: () => string;
  readonly clock?: { now(): number };
  readonly nowIso?: () => string;
};

type SetupJob = {
  readonly id: string;
  readonly senderId: string;
  readonly endpointId: string;
  readonly credentialId: string;
  readonly baseUrl: string;
  readonly revision: number;
  readonly configRev: number;
  readonly intent: Intent | undefined;
  readonly probe?: boolean;
  readonly probeModelId?: string;
  readonly controller: AbortController;
  phase: SetupPhase;
  status: 'running' | 'ready' | 'failed' | 'cancelled' | 'committed';
  discovery?: Discovery;
  findings: SetupFindings;
  errors: readonly SetupError[];
};

export type SetupService = {
  inspect(payload: SetupInspectRequest, senderId?: string): Promise<SetupInspectResponse>;
  confirm(payload: SetupConfirmRequest, senderId?: string): Promise<Receipt<ConfigView>>;
  cancel(payload: SetupCancelRequest, senderId?: string): Promise<void>;
  cancelSender(senderId: string): void;
  cancelAll(): void;
  /** Wait for all currently running inspection jobs to finish (tests/teardown). */
  waitForIdle(): Promise<void>;
  readonly jobs: readonly string[];
};

const DEFAULT_CAPABILITIES: readonly SetupCapabilityFinding[] = [
  { kind: 'capture', status: 'unverified', source: 'none' },
  { kind: 'recognition', status: 'unverified', source: 'none' },
  { kind: 'input', status: 'unverified', source: 'none' },
  { kind: 'evidence', status: 'unverified', source: 'none' },
];

function probeFindingOf(discovery: Discovery): SetupFindingProbe | undefined {
  const probe = discovery.probe;
  if (probe !== undefined) {
    return {
      status: probe.ok ? 'verified' : 'failed',
      ok: probe.ok,
      modelId: probe.modelId,
      requestId: probe.requestId,
      costUsd: probe.costEstimate.costUsd,
      ...(probe.usage === undefined ? {} : { usage: probe.usage }),
      ...(probe.errorCode === undefined ? {} : { errorCode: probe.errorCode }),
      ...(probe.message === undefined ? {} : { message: probe.message }),
      ...(probe.actions === undefined ? {} : { actions: probe.actions }),
    };
  }
  const verification = discovery.models.find(
    (model) => model.id === discovery.requestedModelId && model.verification !== undefined,
  )?.verification;
  if (verification === undefined) {
    return undefined;
  }
  return {
    status: verification.ok ? 'verified' : 'failed',
    ok: verification.ok,
    modelId: verification.requestedModelId,
    requestId: verification.requestId,
    costUsd: verification.costEstimate.costUsd,
    ...(verification.errorCode === undefined ? {} : { errorCode: verification.errorCode }),
    ...(verification.message === undefined ? {} : { message: verification.message }),
  };
}

function findingsOf(discovery: Discovery, extra: Partial<SetupFindings> = {}): SetupFindings {
  const probe = probeFindingOf(discovery);
  return {
    models: [...discovery.models],
    status: discovery.status,
    ...(discovery.recommendedId === undefined ? {} : { recommendedId: discovery.recommendedId }),
    ...(discovery.reasons.length === 0 ? {} : { reasons: [...discovery.reasons] }),
    ...(discovery.catalogReadable === undefined
      ? {}
      : { catalogReadable: discovery.catalogReadable }),
    ...(discovery.usable === undefined ? {} : { usable: discovery.usable }),
    ...(probe === undefined ? {} : { probe }),
    ...extra,
  };
}

function errorsOf(discovery: Discovery): readonly SetupError[] {
  if (discovery.status !== 'failed' && discovery.probe?.ok !== false) return [];
  const errors: SetupError[] = [];
  if (discovery.status === 'failed') {
    errors.push({
      code: discovery.errorCode ?? 'discovery_failed',
      message: discovery.message ?? '模型发现失败',
      ...(discovery.actions === undefined ? {} : { actions: discovery.actions }),
    });
  }
  if (discovery.probe !== undefined && !discovery.probe.ok) {
    errors.push({
      code: discovery.probe.errorCode ?? 'probe_rejected',
      message: discovery.probe.message ?? '最小探测失败',
      ...(discovery.probe.actions === undefined ? {} : { actions: discovery.probe.actions }),
    });
  }
  return errors;
}

function targetFindingOf(
  intent: Intent | undefined,
  resolution: TargetResolution | undefined,
  error: unknown,
): { finding: SetupTargetFinding; error?: SetupError } {
  if (error !== undefined) {
    return {
      finding: {
        status: intent === undefined ? 'pending_intent' : 'missing',
        candidates: [],
        ...(intent === undefined ? { reason: 'intent_required' } : { reason: 'discovery_failed' }),
      },
      error: {
        code: 'target_discovery_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
  if (intent === undefined) {
    return {
      finding: {
        status: 'pending_intent',
        candidates: [],
        reason: 'intent_required',
      },
    };
  }
  if (resolution === undefined) {
    return {
      finding: {
        status: 'missing',
        candidates: [],
        reason: 'no_matching_target',
      },
    };
  }
  const base: Omit<SetupTargetFinding, 'status'> = {
    candidates: [...resolution.candidates],
    ...(resolution.selected === undefined ? {} : { selected: resolution.selected }),
    ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
    ...(resolution.source === undefined ? {} : { source: resolution.source }),
    ...(resolution.launchEffect === undefined ? {} : { launchEffect: resolution.launchEffect }),
  };
  if (resolution.status === 'ambiguous') {
    return {
      finding: {
        ...base,
        status: 'ambiguous',
        clarification: `找到 ${resolution.candidates.length} 个匹配目标，请用文字说明是哪一个应用或窗口；不会自动挑选或手动绑定句柄。`,
      },
    };
  }
  if (resolution.status === 'resolved') {
    return { finding: { ...base, status: 'resolved' } };
  }
  return {
    finding: {
      ...base,
      status: 'missing',
      ...(resolution.launchEffect === undefined
        ? {}
        : { reason: resolution.reason ?? 'launchable_unverified' }),
    },
  };
}

function validStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.length > 0)
  );
}

function validScope(scope: unknown): scope is Scope {
  if (typeof scope !== 'object' || scope === null) return false;
  const record = scope as Record<string, unknown>;
  return (
    validStringArray(record.workspaceRoots) &&
    validStringArray(record.appIds) &&
    validStringArray(record.accountAliases) &&
    validStringArray(record.effects) &&
    validStringArray(record.networkOrigins) &&
    typeof record.rev === 'number' &&
    Number.isInteger(record.rev) &&
    record.rev >= 0
  );
}

function validIntent(value: unknown): value is Intent {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.goal !== 'string' || record.goal.trim().length === 0) return false;
  for (const key of ['appHint', 'accountAlias', 'workspaceId'] as const) {
    if (
      record[key] !== undefined &&
      (typeof record[key] !== 'string' || record[key].trim().length === 0)
    ) {
      return false;
    }
  }
  return true;
}

function permissionModeForScope(_scope: Scope): PermissionMode {
  // Setup never grants standing permission; runs still confirm each effect.
  return 'ask';
}

export function createSetupService(options: SetupServiceOptions): SetupService {
  const jobs = new Map<string, SetupJob>();
  const running = new Map<Promise<void>, SetupJob>();
  const pendingInspections = new Map<string, symbol>();
  const idFactory = options.idFactory ?? (() => randomUUID());
  const revokeCredential = options.revokeCredential ?? revokeModelCredential;
  const discoverModels = options.discoverModels ?? discoverModelsFromEndpoint;
  let sequence = 0;

  const emit = (job: SetupJob): void => {
    options.emit({
      jobId: job.id,
      revision: job.revision,
      phase: job.phase,
      findings: job.findings,
      errors: job.errors,
    });
  };

  const dropJob = (job: SetupJob, status: 'cancelled' | 'committed'): void => {
    job.status = status;
    job.controller.abort();
    jobs.delete(job.id);
    revokeCredential(job.credentialId);
  };

  const cancelJob = (job: SetupJob, emitEvent: boolean): void => {
    if (job.status === 'committed' || job.status === 'cancelled') return;
    job.status = 'cancelled';
    job.phase = 'cancelled';
    job.controller.abort();
    jobs.delete(job.id);
    revokeCredential(job.credentialId);
    if (emitEvent) emit(job);
  };

  const cancelExistingForSender = (senderId: string): void => {
    for (const job of [...jobs.values()]) {
      if (job.senderId === senderId) cancelJob(job, false);
    }
  };

  const isRunning = (job: SetupJob): boolean =>
    jobs.get(job.id) === job && job.status === 'running' && !job.controller.signal.aborted;

  const isCurrent = async (job: SetupJob): Promise<boolean> => {
    if (!isRunning(job)) return false;
    try {
      const view = await options.authority.read();
      return view.rev === job.configRev && view.endpoint.baseUrl === job.baseUrl;
    } catch {
      return false;
    }
  };

  /**
   * Discard a late result (RF1): if the job was cancelled or the committed
   * config moved on, never publish ready findings and destroy the handle.
   */
  const discardStale = (job: SetupJob): void => {
    if (jobs.get(job.id) !== job) return;
    job.status = 'failed';
    job.phase = 'failed';
    job.controller.abort();
    jobs.delete(job.id);
    revokeCredential(job.credentialId);
    job.errors = [{ code: 'stale_revision', message: '地址或配置版本已变化，丢弃过期发现结果' }];
    emit(job);
  };

  const runInspect = async (job: SetupJob): Promise<void> => {
    const cap = [...DEFAULT_CAPABILITIES];
    let target: SetupTargetFinding = {
      status: job.intent === undefined ? 'pending_intent' : 'missing',
      candidates: [],
      ...(job.intent === undefined
        ? { reason: 'intent_required' }
        : { reason: 'no_matching_target' }),
    };
    try {
      job.phase = 'discovering_models';
      emit(job);
      const discovery = await discoverModels(
        {
          baseUrl: job.baseUrl,
          endpointId: job.endpointId,
          credentialId: job.credentialId,
          revision: job.revision,
          senderId: job.senderId,
          ...(job.probe === undefined ? {} : { probe: job.probe }),
          ...(job.probeModelId === undefined ? {} : { probeModelId: job.probeModelId }),
        },
        job.controller.signal,
      );
      if (!(await isCurrent(job)) || !isRunning(job)) {
        discardStale(job);
        return;
      }
      job.discovery = discovery;
      const probe = probeFindingOf(discovery);
      job.findings = findingsOf(discovery, {
        ...(job.intent === undefined ? {} : { intent: job.intent }),
        target,
        capabilities: cap,
      });
      job.errors = errorsOf(discovery);
      job.phase = 'discovering_targets';
      emit(job);

      let targetError: unknown;
      let resolution: TargetResolution | undefined;
      try {
        resolution = await options.inspectTargets?.(job.intent, job.controller.signal);
      } catch (error) {
        targetError = error;
      }
      if (!(await isCurrent(job)) || !isRunning(job)) {
        discardStale(job);
        return;
      }
      const targetOf = targetFindingOf(job.intent, resolution, targetError);
      target = targetOf.finding;

      let capabilities = cap;
      let capError: SetupError | undefined;
      if (options.inspectCapabilities !== undefined) {
        job.phase = 'probing';
        emit({ ...job });
        try {
          capabilities = [
            ...(await options.inspectCapabilities(
              { intent: job.intent, target },
              job.controller.signal,
            )),
          ];
        } catch (error) {
          capError = {
            code: 'capability_probe_failed',
            message: error instanceof Error ? error.message : String(error),
          };
        }
        if (!(await isCurrent(job)) || !isRunning(job)) {
          discardStale(job);
          return;
        }
      }
      const errors = [
        ...job.errors,
        ...(targetOf.error === undefined ? [] : [targetOf.error]),
        ...(capError === undefined ? [] : [capError]),
      ];
      job.findings = findingsOf(discovery, {
        ...(job.intent === undefined ? {} : { intent: job.intent }),
        target,
        capabilities,
      });
      job.errors = errors;
      // A failed probe keeps the discovered catalog models; it still is not a
      // successful discovery, so callers must retry before confirming.
      const failed = discovery.status === 'failed' || probe?.status === 'failed';
      job.phase = failed ? 'failed' : 'ready';
      job.status = failed ? 'failed' : 'ready';
      emit(job);
    } catch (error) {
      if (!(await isCurrent(job)) || !isRunning(job)) {
        discardStale(job);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      job.findings = {
        ...job.findings,
        models: job.findings.models,
        ...(job.intent === undefined ? {} : { intent: job.intent }),
        target,
        capabilities: cap,
      };
      job.errors = [{ code: 'discovery_failed', message }];
      job.phase = 'failed';
      job.status = 'failed';
      emit(job);
    }
  };

  const inspect = async (
    payload: SetupInspectRequest,
    senderId?: string,
  ): Promise<SetupInspectResponse> => {
    if (senderId === undefined || senderId.trim().length === 0) {
      throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, '首次设置必须由受信窗口发起', {
        detail: 'sender_missing',
      });
    }
    if (payload.credentialId.trim().length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '缺少暂存凭据句柄', {
        detail: 'credential_missing',
      });
    }
    if (!Number.isInteger(payload.revision) || payload.revision < 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '配置版本 revision 不合法', {
        detail: 'invalid_revision',
      });
    }
    if (!Number.isInteger(payload.configRev) || payload.configRev < 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '配置版本 configRev 不合法', {
        detail: 'invalid_revision',
      });
    }
    if (payload.intent !== undefined && !validIntent(payload.intent)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '意图必须包含非空目标', {
        detail: 'intent',
      });
    }
    const base = checkDiscoveryBaseUrl(payload.baseUrl);
    if (!base.ok) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, base.message, {
        detail: base.code,
      });
    }
    const inspection = Symbol();
    pendingInspections.set(senderId, inspection);
    let view: ConfigView;
    try {
      view = await options.authority.read();
      if (pendingInspections.get(senderId) !== inspection) {
        throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, '设置检查已取消或被替换', {
          detail: 'aborted',
        });
      }
    } finally {
      if (pendingInspections.get(senderId) === inspection) pendingInspections.delete(senderId);
    }
    if (view.rev !== payload.configRev || view.rev !== payload.revision) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `配置版本已变化：当前 rev ${view.rev}，请求 rev ${payload.revision}/${payload.configRev}`,
        { detail: 'stale_rev' },
      );
    }
    if (base.normalized !== view.endpoint.baseUrl) {
      throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, '凭据仅适用于已保存的模型服务地址', {
        detail: 'credential_scope_mismatch',
      });
    }
    cancelExistingForSender(senderId);
    const jobId = idFactory();
    const job: SetupJob = {
      id: jobId,
      senderId,
      endpointId: view.endpoint.id,
      credentialId: payload.credentialId,
      baseUrl: base.normalized,
      revision: payload.revision,
      configRev: payload.configRev,
      intent: payload.intent,
      ...(payload.probe === undefined ? {} : { probe: payload.probe }),
      ...(payload.probeModelId === undefined ? {} : { probeModelId: payload.probeModelId }),
      controller: new AbortController(),
      phase: 'starting',
      status: 'running',
      findings: {
        models: [],
        ...(payload.intent === undefined ? {} : { intent: payload.intent }),
      },
      errors: [],
    };
    jobs.set(jobId, job);
    emit(job);
    const task = runInspect(job).finally(() => running.delete(task));
    running.set(task, job);
    return { jobId };
  };

  const confirm = async (
    payload: SetupConfirmRequest,
    senderId?: string,
  ): Promise<Receipt<ConfigView>> => {
    const requestId = idFactory();
    const seq = sequence++;
    const reject = (
      code: string,
      status: 'rejected' | 'stale' = 'rejected',
    ): Receipt<ConfigView> => ({ requestId, seq, status, code });

    if (senderId === undefined || senderId.trim().length === 0) {
      return reject('sender_missing', 'stale');
    }
    const job = jobs.get(payload.jobId);
    if (job === undefined) return reject('job_not_found', 'stale');
    if (job.senderId !== senderId) return reject('access_denied', 'stale');
    if (!validIntent(payload.intent)) return reject('intent_required');
    if (!validScope(payload.scope)) return reject('invalid_scope');
    if (payload.scope.rev !== payload.revision || payload.revision !== job.revision) {
      return reject('stale_revision', 'stale');
    }
    if (job.status !== 'ready') {
      return reject(job.status === 'failed' ? 'discovery_failed' : 'job_not_ready', 'stale');
    }
    const view = await options.authority.read();
    if (jobs.get(job.id) !== job || job.controller.signal.aborted) {
      return reject('job_not_found', 'stale');
    }
    if (view.rev !== job.configRev || view.endpoint.baseUrl !== job.baseUrl) {
      dropJob(job, 'cancelled');
      return reject('stale_revision', 'stale');
    }
    const discovery = job.discovery;
    if (discovery === undefined || discovery.status === 'failed') {
      return reject('discovery_failed', 'stale');
    }
    if (discovery.revision !== job.revision) {
      return reject('stale_revision', 'stale');
    }
    if (job.findings.target?.status === 'ambiguous') {
      return reject('target_ambiguous');
    }
    const selection = payload.selection === 'pinned' ? 'pinned' : 'auto';
    const exact = payload.modelId.trim();
    const modelId =
      selection === 'auto' && (exact.length === 0 || exact === 'auto')
        ? (discovery.recommendedId ?? '')
        : exact;
    if (modelId.length === 0) {
      return reject('model_not_found');
    }
    const found = discovery.models.find((model) => model.id === modelId);
    const probeOk = discovery.probe?.ok === true && discovery.probe.modelId === modelId;
    if (selection === 'pinned') {
      if (modelId === 'auto') return reject('model_not_found');
      if (found === undefined && !probeOk) return reject('model_not_found');
      if (!(found?.status === 'verified' || probeOk)) return reject('model_not_verified');
    } else if (found === undefined && !probeOk) {
      return reject('model_not_found');
    }
    const patch: ConfigPatch = {
      endpoint: { baseUrl: job.baseUrl },
      modelId,
      selection,
      permissionMode: permissionModeForScope(payload.scope),
      ...(found === undefined
        ? {}
        : {
            limits: {
              contextWindowTokens: found.contextWindow.value,
              maxOutputTokens: found.maxOutputTokens.value,
            },
          }),
    };
    try {
      const saved = await options.authority.save(view.rev, patch);
      dropJob(job, 'committed');
      return { requestId, seq, status: 'accepted', value: saved };
    } catch (error) {
      const code = error instanceof CapyAgentError ? error.code : ERROR.STORE_ATOMIC_WRITE_FAILED;
      if (error instanceof CapyAgentError && error.detail === 'stale_rev') {
        dropJob(job, 'cancelled');
        return reject(code, 'stale');
      }
      return reject(code);
    }
  };

  const cancel = async (payload: SetupCancelRequest, senderId?: string): Promise<void> => {
    const job = jobs.get(payload.jobId);
    if (job === undefined) return;
    if (senderId !== undefined && job.senderId !== senderId) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '不能取消其他窗口的设置任务', {
        detail: 'access_denied',
      });
    }
    cancelJob(job, true);
  };

  const cancelSender = (senderId: string): void => {
    pendingInspections.delete(senderId);
    for (const job of jobs.values()) {
      if (job.senderId === senderId) cancelJob(job, true);
    }
  };

  const cancelAll = (): void => {
    pendingInspections.clear();
    for (const job of jobs.values()) cancelJob(job, false);
  };

  const waitForIdle = async (): Promise<void> => {
    for (;;) {
      // A superseded/cancelled job may be stuck in an injected discovery promise;
      // its abort already made the result stale, so idle waits only on live jobs.
      const active = [...running.entries()]
        .filter(([, job]) => !job.controller.signal.aborted)
        .map(([task]) => task);
      if (active.length === 0) return;
      await Promise.allSettled(active);
    }
  };

  return {
    inspect,
    confirm,
    cancel,
    cancelSender,
    cancelAll,
    waitForIdle,
    get jobs() {
      return [...jobs.keys()];
    },
  };
}
