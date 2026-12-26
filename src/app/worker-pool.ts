import { fork, type Serializable } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import type { EvidenceRef } from '../contracts/common.js';
import type { Effect, EffectPrincipal } from '../contracts/effect.js';
import { effectSchema } from '../contracts/effect.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import {
  type ExecutionRef,
  type LeaseMode,
  type Scope,
  scopeSchema,
} from '../contracts/execution.js';
import type {
  ModelAttemptCeiling,
  ModelAttemptLedger,
  ModelAttemptOutcome,
} from '../contracts/model.js';
import type { BudgetSnapshot } from '../contracts/run.js';
import {
  DEFAULT_MAX_PARALLEL_WORKERS,
  DEFAULT_MAX_WORKER_DEPTH,
  type OutputClaimResult,
  outputClaimResultSchema,
  type ParentSummaryClaim,
  parentSummaryClaimSchema,
  type SpawnAgentRequest,
  spawnAgentRequestSchema,
  WORKER_SCHEMA_VERSION,
  type WorkerBootstrap,
  type WorkerDecision,
  type WorkerEffectResult,
  type WorkerEvidenceSource,
  type WorkerGrant,
  type WorkerHistoryEntry,
  type WorkerNode,
  type WorkerOutputClaim,
  type WorkerParentMessage,
  type WorkerProgress,
  type WorkerReady,
  type WorkerRef,
  type WorkerResult,
  type WorkerRpcRequest,
  type WorkerRpcResponse,
  type WorkerTraceEvent,
  type WorkerTree,
  type WorkerWindowGrant,
  workerBootstrapSchema,
  workerChildMessageSchema,
  workerDecisionSchema,
  workerEffectResultSchema,
  workerGrantSchema,
  workerNodeSchema,
  workerOutputClaimSchema,
  workerRefSchema,
  workerResultSchema,
  workerRpcFailureSchema,
  workerRpcSuccessSchema,
  workerTraceEventSchema,
  workerTreeSchema,
} from '../contracts/worker.js';
import { accountOutcome } from '../core/loop/attempt-ledger.js';
import type { Clock } from '../core/loop/ports.js';

/**
 * Parent-host subagent pool (0.2.0, T19).
 *
 * The pool owns admission (depth, parallelism and window capabilities), runs
 * each worker in an isolated process, validates IPC, and records worker model
 * sends in the run ledger. Children receive only a derived grant and a minimal
 * task, never credentials, device handles, root permissions or prior approvals.
 */

/* --------------------------------------------------------- process transport */

export type WorkerProcessSpec = {
  readonly entryPath: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly argv: readonly string[];
};

export type WorkerExitInfo = { readonly code: number | null; readonly signal: string | null };

export interface WorkerChildTransport {
  send(message: unknown): void;
  onMessage(handler: (message: unknown) => void): void;
  onExit(handler: (info: WorkerExitInfo) => void): void;
  kill(): void;
}

export type WorkerProcessFactory = (spec: WorkerProcessSpec) => WorkerChildTransport;

const WORKER_ENV_ALLOWLIST = [
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'WINDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TZ',
] as const;

/** Minimal environment for a child: no tokens, keys, credentials or host paths. */
export function sanitizedWorkerEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // Windows environment names are case-insensitive and arrive as e.g. Path,
  // SystemRoot, ComSpec and windir; match folded and emit the canonical name
  // so workers keep PATH/SystemRoot instead of losing them on Windows.
  const byFoldedName = new Map<string, string>();
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string' && value.length > 0) byFoldedName.set(key.toLowerCase(), value);
  }
  for (const key of WORKER_ENV_ALLOWLIST) {
    const value = byFoldedName.get(key.toLowerCase());
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** CLI / Node runtime transport: fork the same trusted worker entry over IPC. */
export function createNodeForkTransport(spec: WorkerProcessSpec): WorkerChildTransport {
  const child = fork(spec.entryPath, [...spec.argv], {
    cwd: spec.cwd,
    env: spec.env,
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  });
  return {
    send(message) {
      if (!child.connected) throw new Error('worker IPC channel is not connected');
      child.send(message as Serializable, (error) => {
        if (error !== undefined && error !== null) {
          child.kill();
        }
      });
    },
    onMessage(handler) {
      child.on('message', handler);
    },
    onExit(handler) {
      child.once('exit', (code, signal) => handler({ code, signal }));
    },
    kill() {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    },
  };
}

/* ---------------------------------------------------------------- pool types */

export type WorkerBroker = {
  decide(input: {
    readonly worker: WorkerRef;
    readonly grant: WorkerGrant;
    readonly goal: string;
    readonly step: number;
    readonly history: readonly WorkerHistoryEntry[];
    readonly signal: AbortSignal;
  }): Promise<WorkerDecision>;
  executeEffect(input: {
    readonly worker: WorkerRef;
    readonly grant: WorkerGrant;
    readonly effect: Effect;
    readonly step: number;
    readonly signal: AbortSignal;
  }): Promise<WorkerEffectResult>;
};

/** T20 lifecycle wiring: register on admit, clean up before terminal settle. */
export type WorkerPoolResourceHooks = {
  readonly onSpawned?: (input: {
    readonly ref: WorkerRef;
    readonly grant: WorkerGrant;
  }) => void | Promise<void>;
  readonly onEnding?: (input: {
    readonly ref: WorkerRef;
    readonly grant: WorkerGrant;
    readonly status: WorkerResult['status'];
  }) => void | Promise<void>;
};

export type WorkerPoolOptions = {
  readonly runId: string;
  readonly parentAgentId: string;
  readonly parentScope: Scope;
  readonly parentTools?: readonly string[];
  readonly parentWindows?: readonly WorkerWindowGrant[];
  readonly ledger: ModelAttemptLedger;
  readonly parentTraceId?: string;
  /** Depth of the agent that owns this pool; root is 0. */
  readonly parentDepth?: number;
  readonly maxDepth?: number;
  readonly maxParallel?: number;
  readonly workerEntryPath?: string;
  readonly processFactory?: WorkerProcessFactory;
  readonly clock?: Clock;
  readonly env?: NodeJS.ProcessEnv;
  /** Base directory; each worker gets an isolated `.capyagent/workers/<id>` cwd. */
  readonly workerWorkspaceRoot?: string;
  readonly idFactory?: () => string;
  readonly effectIdFactory?: () => string;
  readonly claimIdFactory?: () => string;
  readonly readyTimeoutMs?: number;
  readonly broker?: WorkerBroker;
  readonly resourceHooks?: WorkerPoolResourceHooks;
  readonly traceSink?: (event: WorkerTraceEvent) => void | Promise<void>;
  readonly signal?: AbortSignal;
};

export type WorkerPoolMetrics = {
  readonly activeWorkers: number;
  readonly lateEffects: number;
  readonly blockedLateRequests: number;
  readonly admitted: number;
  readonly rejected: number;
};

type WorkerAttempt = {
  readonly ceiling: ModelAttemptCeiling;
  readonly modelVersion: string;
  readonly startedAt: number;
  settlement?: Promise<BudgetSnapshot>;
};

/* ------------------------------------------------------------------ helpers */

function intersect(parent: readonly string[], requested: readonly string[] | undefined): string[] {
  if (requested === undefined) return [];
  const allowed = new Set(requested);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of parent) {
    if (allowed.has(value) && !seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

function normalizeWindows(grants: readonly WorkerWindowGrant[] | undefined): WorkerWindowGrant[] {
  if (grants === undefined) return [];
  const byId = new Map<string, LeaseMode>();
  for (const grant of grants) {
    const existing = byId.get(grant.windowId);
    if (existing === undefined || grant.mode === 'write') byId.set(grant.windowId, grant.mode);
  }
  return [...byId.entries()]
    .map(([windowId, mode]) => ({ windowId, mode }))
    .sort((left, right) => left.windowId.localeCompare(right.windowId));
}

export function deriveWorkerGrant(options: {
  workerId: string;
  request: SpawnAgentRequest;
  parent: {
    runId: string;
    agentId: string;
    rootAgentId: string;
    depth: number;
    scope: Scope;
    tools: readonly string[];
    windows: readonly WorkerWindowGrant[];
  };
  traceId: string;
  parentTraceId: string;
}): WorkerGrant {
  const { request, parent } = options;
  const requested = request.scope;
  const scope = scopeSchema.parse({
    workspaceRoots: intersect(parent.scope.workspaceRoots, requested.workspaceRoots),
    appIds: intersect(parent.scope.appIds, requested.appIds),
    accountAliases: intersect(parent.scope.accountAliases, requested.accountAliases),
    effects: intersect(parent.scope.effects, requested.effects),
    networkOrigins: intersect(parent.scope.networkOrigins, requested.networkOrigins),
    rev: parent.scope.rev,
  });
  const tools = intersect(parent.tools, requested.tools);
  const parentWindows = new Map(parent.windows.map((grant) => [grant.windowId, grant.mode]));
  const requestedWindows = normalizeWindows(requested.windows);
  const windows: WorkerWindowGrant[] = [];
  for (const requestedWindow of requestedWindows) {
    const parentMode = parentWindows.get(requestedWindow.windowId);
    if (parentMode === undefined) continue;
    const mode: LeaseMode =
      parentMode === 'write' && requestedWindow.mode === 'write' ? 'write' : 'read';
    windows.push({ windowId: requestedWindow.windowId, mode });
  }
  return workerGrantSchema.parse({
    agentId: options.workerId,
    parentAgentId: parent.agentId,
    rootAgentId: parent.rootAgentId,
    runId: parent.runId,
    role: request.role,
    depth: parent.depth + 1,
    scope,
    tools,
    windows,
    traceId: options.traceId,
    parentTraceId: options.parentTraceId,
  });
}

function pathWithin(root: string, candidate: string): boolean {
  const rootPath = path.resolve(root);
  const candidatePath = path.resolve(candidate);
  const relative = path.relative(rootPath, candidatePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function mergeEvidence(left: readonly EvidenceRef[], right: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Set<string>();
  const merged: EvidenceRef[] = [];
  for (const ref of [...left, ...right]) {
    const key = JSON.stringify(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }
  return merged;
}

function mergeStrings(left: readonly string[], right: readonly string[]): string[] {
  const seen = new Set(left);
  const merged = [...left];
  for (const value of right) {
    if (seen.has(value)) continue;
    seen.add(value);
    merged.push(value);
  }
  return merged;
}

function workerCapabilityError(message: string): CapyAgentError {
  return new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, message);
}

/* --------------------------------------------------------------- worker pool */

// A result from the child can supplement, but never replace, the host's records.
type WorkerCompletion = Pick<WorkerResult, 'status' | 'summary'> &
  Partial<Pick<WorkerResult, 'evidenceRefs' | 'attemptIds' | 'unresolved'>>;

type WorkerRecord = {
  readonly ref: WorkerRef;
  readonly grant: WorkerGrant;
  readonly goal: string;
  readonly startedAt: number;
  readonly reservations: Set<Promise<string>>;
  /** A null entry has already been settled and counted. */
  readonly attempts: Map<string, WorkerAttempt | null>;
  readonly node: WorkerNode;
  readonly abort: AbortController;
  readonly resultPromise: Promise<WorkerResult>;
  resolveResult: (result: WorkerResult) => void;
  readyPromise: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: unknown) => void;
  readySettled: boolean;
  child?: WorkerChildTransport;
  childExited?: Promise<void>;
  readyTimer?: NodeJS.Timeout;
  sealed: boolean;
  finalized: boolean;
};

export class WorkerPool {
  private readonly options: WorkerPoolOptions;
  private readonly clock: Clock;
  private readonly maxParallel: number;
  private readonly maxDepth: number;
  private readonly parentDepth: number;
  private readonly rootAgentId: string;
  private readonly parentTraceId: string;
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly windowGrants = new Map<string, WorkerWindowGrant[]>();
  private readonly outputClaims: WorkerOutputClaim[] = [];
  private readonly mergeWriters = new Map<string, string>();
  private readonly parentSummaries: ParentSummaryClaim[] = [];
  private readonly traceLog: WorkerTraceEvent[] = [];
  private admissionChain: Promise<void> = Promise.resolve();
  private traceSeq = 0;
  private active = 0;
  private stopped = false;
  private lateEffectCount = 0;
  private blockedLateRequestCount = 0;
  private admittedCount = 0;
  private rejectedCount = 0;
  private readonly abortListener?: () => void;

  constructor(options: WorkerPoolOptions) {
    this.options = options;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.maxParallel = authorizePositiveInt(
      options.maxParallel ?? DEFAULT_MAX_PARALLEL_WORKERS,
      'maxParallel',
    );
    this.maxDepth = authorizeNonNegativeInt(
      options.maxDepth ?? DEFAULT_MAX_WORKER_DEPTH,
      'maxDepth',
    );
    this.parentDepth = authorizeNonNegativeInt(options.parentDepth ?? 0, 'parentDepth');
    this.rootAgentId = options.parentAgentId;
    this.parentTraceId = options.parentTraceId ?? `trace:${options.runId}:${options.parentAgentId}`;
    if (options.signal !== undefined) {
      if (options.signal.aborted) this.stopped = true;
      else {
        const listener = (): void => {
          void this.revoke('parent_revoked');
        };
        options.signal.addEventListener('abort', listener, { once: true });
        this.abortListener = listener;
      }
    }
  }

  get activeWorkers(): number {
    return this.active;
  }

  /** Effects that the broker executed after their worker had been sealed. */
  get lateEffects(): number {
    return this.lateEffectCount;
  }

  /** Late effect requests refused before the broker could execute them. */
  get blockedLateRequests(): number {
    return this.blockedLateRequestCount;
  }

  get stoppedAccepting(): boolean {
    return this.stopped;
  }

  metrics(): WorkerPoolMetrics {
    return {
      activeWorkers: this.active,
      lateEffects: this.lateEffectCount,
      blockedLateRequests: this.blockedLateRequestCount,
      admitted: this.admittedCount,
      rejected: this.rejectedCount,
    };
  }

  traceEvents(): readonly WorkerTraceEvent[] {
    return this.traceLog;
  }

  /** Stop accepting workers and wait for active trees to cancel and record usage. */
  async revoke(reason = 'parent_revoked'): Promise<void> {
    this.stopAccepting();
    await this.cancelAll(reason);
  }

  /** Stop accepting new workers but let already admitted ones finish. */
  stopAccepting(): void {
    this.stopped = true;
    this.detachAbortListener();
  }

  async cancelAgent(agentId: string, reason = 'parent_cancel'): Promise<void> {
    if (agentId === this.options.parentAgentId) {
      await this.revoke(reason);
      return;
    }
    const record = this.workers.get(agentId);
    if (record === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${agentId}`);
    }
    this.cancelTree(agentId, reason);
    await record.resultPromise;
  }

  async cancelAll(reason = 'parent_cancel'): Promise<void> {
    const active = [...this.workers.values()].filter((record) => !record.finalized);
    for (const record of active) this.cancelTree(record.ref.agentId, reason);
    await Promise.all(active.map((record) => record.resultPromise));
  }

  joinAgent(agentId: string): Promise<WorkerResult> {
    const record = this.workers.get(agentId);
    if (record === undefined) {
      return Promise.reject(
        new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${agentId}`),
      );
    }
    return record.resultPromise;
  }

  /** Server-issued grant for a worker; used by the parent loop before joining. */
  grantOf(agentId: string): WorkerGrant | undefined {
    return this.workers.get(agentId)?.grant;
  }

  async spawnAgent(input: SpawnAgentRequest): Promise<WorkerRef> {
    const parsed = spawnAgentRequestSchema.safeParse(input);
    if (!parsed.success) {
      this.rejectedCount += 1;
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid spawnAgent request', {
        cause: parsed.error,
      });
    }
    if (this.stopped) {
      this.rejectedCount += 1;
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'worker pool is no longer accepting', {
        detail: 'worker_admission_closed',
      });
    }
    const request = parsed.data;
    const task = this.admissionChain.then(() => this.admit(request));
    this.admissionChain = task.then(
      () => undefined,
      () => undefined,
    );
    const admitted = await task;
    await admitted.readyPromise;
    return admitted.ref;
  }

  private async admit(request: SpawnAgentRequest): Promise<WorkerRecord> {
    if (this.stopped) {
      this.rejectedCount += 1;
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'worker pool is no longer accepting', {
        detail: 'worker_admission_closed',
      });
    }
    const depth = this.parentDepth + 1;
    if (depth > this.maxDepth) {
      this.rejectedCount += 1;
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'worker depth limit reached', {
        detail: 'worker_depth_limit',
      });
    }
    if (this.active >= this.maxParallel) {
      this.rejectedCount += 1;
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'worker parallelism limit reached', {
        detail: 'worker_parallel_limit',
      });
    }
    const workerId = (this.options.idFactory ?? (() => `worker-${randomUUID()}`))();
    if (typeof workerId !== 'string' || workerId.length === 0) {
      this.rejectedCount += 1;
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'idFactory returned an empty id');
    }
    if (this.workers.has(workerId)) {
      this.rejectedCount += 1;
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `duplicate worker id ${workerId}`);
    }
    const traceId = `${this.parentTraceId}/${workerId}`;
    const grant = deriveWorkerGrant({
      workerId,
      request,
      parent: {
        runId: this.options.runId,
        agentId: this.options.parentAgentId,
        rootAgentId: this.rootAgentId,
        depth: this.parentDepth,
        scope: scopeSchema.parse(this.options.parentScope),
        tools: this.options.parentTools ?? [],
        windows: this.options.parentWindows ?? [],
      },
      traceId,
      parentTraceId: this.parentTraceId,
    });
    if (this.windowConflict(grant.windows)) {
      this.rejectedCount += 1;
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'worker window is busy', {
        detail: 'worker_window_busy',
      });
    }
    const startedAt = this.clock.now();
    const createdAt = new Date(startedAt).toISOString();
    const ref = workerRefSchema.parse({
      agentId: workerId,
      runId: this.options.runId,
      parentAgentId: this.options.parentAgentId,
      rootAgentId: this.rootAgentId,
      role: request.role,
      depth,
      status: 'running',
      createdAt,
      traceId,
      parentTraceId: this.parentTraceId,
    });
    const node = workerNodeSchema.parse({
      agentId: workerId,
      runId: this.options.runId,
      parentAgentId: this.options.parentAgentId,
      rootAgentId: this.rootAgentId,
      role: request.role,
      depth,
      status: 'running',
      cost: {
        stepsUsed: 0,
        tokensUsed: 0,
        costUsd: 0,
        durationMs: 0,
      },
      evidenceRefs: [],
      attemptIds: [],
      unresolved: [],
      summary: null,
      createdAt,
      endedAt: null,
      traceId,
      parentTraceId: this.parentTraceId,
    });
    const { promise: resultPromise, resolve: resolveResult } =
      Promise.withResolvers<WorkerResult>();
    const {
      promise: readyPromise,
      resolve: resolveReady,
      reject: rejectReady,
    } = Promise.withResolvers<void>();
    // The caller always awaits readyPromise in spawnAgent.
    readyPromise.catch(() => undefined);
    const record: WorkerRecord = {
      ref,
      grant,
      goal: request.goal,
      startedAt,
      reservations: new Set(),
      attempts: new Map(),
      node,
      abort: new AbortController(),
      resultPromise,
      resolveResult,
      readyPromise,
      resolveReady,
      rejectReady,
      readySettled: false,
      sealed: false,
      finalized: false,
    };
    this.workers.set(workerId, record);
    this.windowGrants.set(workerId, grant.windows);
    this.active += 1;
    this.admittedCount += 1;
    this.emitSpawned(record);
    try {
      if (!record.sealed) {
        await this.options.resourceHooks?.onSpawned?.({ ref: record.ref, grant: record.grant });
        if (!record.sealed) await this.startWorker(record);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.finalize(record, { status: 'failed', summary: message });
      throw error;
    }
    return record;
  }

  private async startWorker(record: WorkerRecord): Promise<void> {
    const workerBase =
      this.options.workerWorkspaceRoot ??
      record.grant.scope.workspaceRoots[0] ??
      path.join(os.tmpdir(), 'capyagent-workers', this.options.runId);
    const cwd = path.join(path.resolve(workerBase), '.capyagent', 'workers', record.ref.agentId);
    await mkdir(cwd, { recursive: true });
    if (record.sealed) return;
    const entryPath =
      this.options.workerEntryPath ?? fileURLToPath(new URL('./worker-entry.js', import.meta.url));
    const factory = this.options.processFactory ?? createNodeForkTransport;
    const env = sanitizedWorkerEnv(this.options.env ?? process.env);
    const child = factory({ entryPath, cwd, env, argv: [] });
    record.child = child;
    const { promise: childExited, resolve: onChildExited } = Promise.withResolvers<void>();
    record.childExited = childExited;
    child.onMessage((message) => {
      void this.handleChildMessage(record, message);
    });
    child.onExit((info) => {
      onChildExited();
      this.handleChildExit(record, info.code, info.signal);
    });
    const bootstrap: WorkerBootstrap = workerBootstrapSchema.parse({
      type: 'worker.bootstrap',
      schemaVersion: WORKER_SCHEMA_VERSION,
      worker: record.ref,
      grant: record.grant,
      task: { goal: record.goal },
      workspaceDir: cwd,
    });
    const readyTimeoutMs = Math.max(1, this.options.readyTimeoutMs ?? 10_000);
    record.readyTimer = setTimeout(() => {
      if (record.readySettled || record.sealed) return;
      record.readySettled = true;
      const error = new CapyAgentError(ERROR.DEVICE_HOST_START_FAILED, 'worker ready timeout');
      record.rejectReady(error);
      void this.finalize(record, {
        status: 'failed',
        summary: 'worker ready timeout',
        unresolved: ['worker_ready_timeout'],
      });
    }, readyTimeoutMs);
    record.readyTimer.unref?.();
    try {
      child.send(bootstrap);
    } catch (error) {
      throw new CapyAgentError(ERROR.DEVICE_HOST_START_FAILED, 'failed to bootstrap worker', {
        cause: error,
      });
    }
  }

  private cancelTree(agentId: string, reason: string): void {
    for (const candidate of this.workers.values()) {
      if (candidate.ref.parentAgentId === agentId && !candidate.finalized) {
        this.cancelTree(candidate.ref.agentId, reason);
      }
    }
    const record = this.workers.get(agentId);
    if (record === undefined || record.sealed) return;
    void this.finalize(
      record,
      { status: 'cancelled', summary: `worker cancelled: ${reason}` },
      reason,
    );
  }

  private async finalize(
    record: WorkerRecord,
    completion: WorkerCompletion,
    cancelReason?: string,
  ): Promise<WorkerResult> {
    if (record.sealed) return record.resultPromise;
    record.sealed = true;
    const endedAt = this.clock.now();
    record.node.cost.durationMs = Math.max(0, Math.floor(endedAt - record.startedAt));
    const child = record.child;
    delete record.child;
    clearTimeout(record.readyTimer);
    delete record.readyTimer;
    record.abort.abort();
    if (cancelReason !== undefined && child !== undefined) {
      try {
        child.send({ type: 'worker.cancel', reason: cancelReason });
      } catch {
        // process may already be gone
      }
    }
    // Release inputs and leases before publishing the terminal result.
    try {
      await this.options.resourceHooks?.onEnding?.({
        ref: record.ref,
        grant: record.grant,
        status: completion.status,
      });
    } catch {
      // Resource cleanup must not swallow the terminal result.
    }
    if (child !== undefined) {
      try {
        child.kill();
      } catch {
        // already exited
      }
      // Wait for the process to actually exit before publishing the result:
      // its cwd is the worker directory, which Windows cannot remove while
      // the process is still dying (EBUSY). Bounded so a transport that
      // never reports exit cannot hang finalization.
      if (record.childExited !== undefined) {
        await Promise.race([
          record.childExited,
          new Promise<void>((resolveDelay) => {
            const timer = setTimeout(resolveDelay, 2_000);
            timer.unref?.();
          }),
        ]);
      }
    }
    await this.settleOpenAttempts(record, endedAt);
    const result = workerResultSchema.parse({
      agentId: record.ref.agentId,
      status: completion.status,
      summary: completion.summary,
      evidenceRefs: mergeEvidence(record.node.evidenceRefs, completion.evidenceRefs ?? []),
      attemptIds: mergeStrings(record.node.attemptIds, completion.attemptIds ?? []),
      unresolved: mergeStrings(record.node.unresolved, completion.unresolved ?? []),
    });
    record.node.status = result.status;
    record.node.endedAt = new Date(endedAt).toISOString();
    if (cancelReason !== undefined) record.node.cancelReason = cancelReason;
    record.node.evidenceRefs = [...result.evidenceRefs];
    record.node.attemptIds = [...result.attemptIds];
    record.node.unresolved = [...result.unresolved];
    record.node.summary = result.summary;
    record.finalized = true;
    this.active -= 1;
    this.windowGrants.delete(record.ref.agentId);
    this.emitFinished(record, result);
    record.resolveResult(result);
    if (!record.readySettled) {
      record.readySettled = true;
      const readyError =
        result.status === 'cancelled'
          ? new CapyAgentError(ERROR.DEVICE_CANCELLED, 'worker cancelled before ready')
          : new CapyAgentError(ERROR.DEVICE_HOST_START_FAILED, 'worker ended before ready');
      record.rejectReady(readyError);
    }
    return result;
  }

  private handleChildExit(record: WorkerRecord, code: number | null, signal: string | null): void {
    if (record.sealed) return;
    if (!record.readySettled) {
      record.readySettled = true;
      const error = new CapyAgentError(
        ERROR.DEVICE_HOST_START_FAILED,
        `worker exited before ready (code=${String(code)}, signal=${String(signal)})`,
      );
      record.rejectReady(error);
    }
    const summary = `worker exited before result (code=${String(code)}, signal=${String(signal)})`;
    void this.finalize(record, { status: 'failed', summary });
  }

  private async handleChildMessage(record: WorkerRecord, raw: unknown): Promise<void> {
    const parsed = workerChildMessageSchema.safeParse(raw);
    if (!parsed.success) {
      if (!record.sealed) {
        record.node.errorCode = ERROR.CONTRACT_VALIDATION_FAILED;
        await this.finalize(record, {
          status: 'failed',
          summary: 'worker sent an invalid message',
        });
      }
      return;
    }
    if (record.sealed) {
      if (parsed.data.type === 'worker.rpc') this.blockedLateRequestCount += 1;
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case 'worker.ready':
        this.handleReady(record, message);
        return;
      case 'worker.progress':
        this.handleProgress(record, message);
        return;
      case 'worker.result': {
        const { result } = message;
        if (result.agentId !== record.ref.agentId) {
          await this.finalize(record, {
            status: 'failed',
            summary: 'worker result agentId mismatch',
          });
          return;
        }
        await this.finalize(record, result);
        return;
      }
      case 'worker.error': {
        record.node.errorCode = message.code;
        await this.finalize(record, {
          status: 'failed',
          summary: `${message.code}: ${message.message}`,
        });
        return;
      }
      case 'worker.rpc':
        await this.handleRpc(record, message);
        return;
    }
  }

  private handleReady(record: WorkerRecord, message: WorkerReady): void {
    if (message.agentId !== record.ref.agentId) {
      if (!record.readySettled) {
        record.readySettled = true;
        record.rejectReady(
          new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, 'worker ready agentId mismatch'),
        );
      }
      void this.finalize(record, { status: 'failed', summary: 'worker ready agentId mismatch' });
      return;
    }
    clearTimeout(record.readyTimer);
    delete record.readyTimer;
    if (!record.readySettled) {
      record.readySettled = true;
      record.resolveReady();
    }
  }

  private handleProgress(record: WorkerRecord, message: WorkerProgress): void {
    if (record.sealed) return;
    if (message.agentId !== record.ref.agentId) return;
    record.node.evidenceRefs = mergeEvidence(record.node.evidenceRefs, message.evidenceRefs);
    record.node.attemptIds = mergeStrings(record.node.attemptIds, message.attemptIds);
    record.node.summary = message.summary;
  }

  private async handleRpc(record: WorkerRecord, request: WorkerRpcRequest): Promise<void> {
    if (record.sealed) {
      this.blockedLateRequestCount += 1;
      this.sendRpcFailure(record, request, ERROR.DEVICE_CANCELLED, 'worker is cancelled');
      return;
    }
    if (request.method === 'task.decide') {
      await this.handleDecideRpc(record, request);
      return;
    }
    await this.handleEffectRpc(record, request);
  }

  private async handleDecideRpc(
    record: WorkerRecord,
    request: Extract<WorkerRpcRequest, { method: 'task.decide' }>,
  ): Promise<void> {
    const broker = this.options.broker;
    if (broker === undefined) {
      this.sendRpcFailure(record, request, 'worker_broker_unavailable', 'no broker configured');
      return;
    }
    record.node.cost.stepsUsed += 1;
    try {
      const decision = await broker.decide({
        worker: record.ref,
        grant: record.grant,
        goal: record.goal,
        step: request.payload.step,
        history: request.payload.history,
        signal: record.abort.signal,
      });
      if (record.sealed) return;
      const checked = workerDecisionSchema.parse(decision);
      const response = workerRpcSuccessSchema.parse({
        type: 'worker.rpc.response',
        requestId: request.requestId,
        method: 'task.decide',
        ok: true,
        result: checked,
      });
      this.sendToWorker(record, response);
    } catch (error) {
      if (record.sealed) return;
      const code = error instanceof CapyAgentError ? error.code : 'worker_broker_error';
      const message = error instanceof Error ? error.message : String(error);
      this.sendRpcFailure(record, request, code, message);
    }
  }

  private async handleEffectRpc(
    record: WorkerRecord,
    request: Extract<WorkerRpcRequest, { method: 'effect.execute' }>,
  ): Promise<void> {
    let delegated: Effect;
    try {
      delegated = this.delegateEffectForRecord(record, request.payload.effect);
    } catch (error) {
      const code = error instanceof CapyAgentError ? error.code : ERROR.AUTHORIZATION_REQUIRED;
      const message = error instanceof Error ? error.message : String(error);
      this.sendRpcFailure(record, request, code, message);
      return;
    }
    if (record.sealed) {
      this.blockedLateRequestCount += 1;
      this.sendRpcFailure(record, request, ERROR.DEVICE_CANCELLED, 'worker is cancelled');
      return;
    }
    const broker = this.options.broker;
    if (broker === undefined) {
      this.sendRpcFailure(record, request, 'worker_broker_unavailable', 'no broker configured');
      return;
    }
    try {
      const result = workerEffectResultSchema.parse(
        await broker.executeEffect({
          worker: record.ref,
          grant: record.grant,
          effect: delegated,
          step: request.payload.step,
          signal: record.abort.signal,
        }),
      );
      if (record.sealed) {
        if (result.ok) this.lateEffectCount += 1;
        return;
      }
      record.node.evidenceRefs = mergeEvidence(record.node.evidenceRefs, result.evidenceRefs);
      record.node.attemptIds = mergeStrings(record.node.attemptIds, result.attemptIds);
      const response = workerRpcSuccessSchema.parse({
        type: 'worker.rpc.response',
        requestId: request.requestId,
        method: 'effect.execute',
        ok: true,
        result,
      });
      this.sendToWorker(record, response);
    } catch (error) {
      if (record.sealed) return;
      const code = error instanceof CapyAgentError ? error.code : 'worker_effect_failed';
      const message = error instanceof Error ? error.message : String(error);
      this.sendRpcFailure(record, request, code, message);
    }
  }

  private sendRpcFailure(
    record: WorkerRecord,
    request: Pick<WorkerRpcRequest, 'requestId' | 'method'>,
    code: string,
    message: string,
  ): void {
    if (record.finalized) return;
    const response: WorkerRpcResponse = workerRpcFailureSchema.parse({
      type: 'worker.rpc.response',
      requestId: request.requestId,
      method: request.method,
      ok: false,
      code,
      message,
    });
    this.sendToWorker(record, response);
  }

  private sendToWorker(record: WorkerRecord, message: WorkerParentMessage): void {
    if (record.finalized || record.child === undefined) return;
    try {
      record.child.send(message);
    } catch {
      // exit handler finalizes the worker
    }
  }

  /* ---------------------------------------------------- usage / capabilities */

  /** Record one upcoming provider send under the authenticated worker principal. */
  async reserveWorkerAttempt(
    agentId: string,
    ref: ExecutionRef,
    ceiling: ModelAttemptCeiling,
    modelVersion: string,
  ): Promise<string> {
    const record = this.requireActiveWorker(agentId);
    const startedAt = this.clock.now();
    const reservation = this.options.ledger
      .reserve({ ...ref, runId: record.ref.runId, agentId }, ceiling)
      .then((attemptId) => {
        record.attempts.set(attemptId, { ceiling, modelVersion, startedAt });
        record.node.attemptIds.push(attemptId);
        return attemptId;
      });
    record.reservations.add(reservation);
    try {
      const attemptId = await reservation;
      // Retain the durable record if cancellation raced with reserve, but never start its send.
      this.requireActiveWorker(agentId);
      return attemptId;
    } finally {
      record.reservations.delete(reservation);
    }
  }

  async settleWorkerAttempt(
    agentId: string,
    attemptId: string,
    outcome: ModelAttemptOutcome,
  ): Promise<BudgetSnapshot> {
    const record = this.workers.get(agentId);
    if (record === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${agentId}`);
    }
    const attempt = record.attempts.get(attemptId);
    if (attempt === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker attempt ${attemptId}`);
    }
    // The ledger returns its current snapshot for a duplicate without changing usage.
    if (attempt === null) return this.options.ledger.settle(attemptId, outcome);
    if (record.finalized) {
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, `worker ${agentId} is finished`);
    }
    return attempt.settlement ?? this.settleAttempt(record, attemptId, attempt, outcome);
  }

  private settleAttempt(
    record: WorkerRecord,
    attemptId: string,
    attempt: WorkerAttempt,
    outcome: ModelAttemptOutcome,
  ): Promise<BudgetSnapshot> {
    const settlement = this.options.ledger.settle(attemptId, outcome).then(
      (snapshot) => {
        const accounting = accountOutcome(outcome, attempt.ceiling);
        const cost = record.node.cost;
        cost.tokensUsed += accounting.totalTokens ?? accounting.conservativeHoldTokens;
        cost.costUsd =
          cost.costUsd === null || accounting.costUsd === null
            ? null
            : cost.costUsd + accounting.costUsd;
        record.attempts.set(attemptId, null);
        return snapshot;
      },
      (error: unknown) => {
        delete attempt.settlement;
        throw error;
      },
    );
    attempt.settlement = settlement;
    return settlement;
  }

  private async settleOpenAttempts(record: WorkerRecord, endedAt: number): Promise<void> {
    if (record.reservations.size > 0) await Promise.allSettled(record.reservations);
    const settlements: Promise<BudgetSnapshot>[] = [];
    for (const [attemptId, attempt] of record.attempts) {
      if (attempt === null) continue;
      settlements.push(
        attempt.settlement ??
          this.settleAttempt(record, attemptId, attempt, {
            purpose: 'act',
            modelVersion: attempt.modelVersion,
            status: 'unknown',
            durationMs: Math.max(0, Math.floor(endedAt - attempt.startedAt)),
          }),
      );
    }
    if (settlements.length === 0) return;
    const failed = (await Promise.allSettled(settlements)).find(
      (result) => result.status === 'rejected',
    );
    if (failed !== undefined) {
      record.node.cost.costUsd = null;
      record.node.errorCode =
        failed.reason instanceof CapyAgentError
          ? failed.reason.code
          : ERROR.STORE_ATOMIC_WRITE_FAILED;
    }
  }

  private requireActiveWorker(agentId: string): WorkerRecord {
    const record = this.workers.get(agentId);
    if (record === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${agentId}`);
    }
    if (record.sealed) {
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, `worker ${agentId} is cancelled`);
    }
    return record;
  }

  private windowConflict(requested: readonly WorkerWindowGrant[]): boolean {
    if (requested.length === 0) return false;
    const activeGrants: WorkerWindowGrant[] = [];
    for (const record of this.workers.values()) {
      if (record.finalized) continue;
      const grants = this.windowGrants.get(record.ref.agentId);
      if (grants !== undefined) activeGrants.push(...grants);
    }
    for (const request of requested) {
      for (const existing of activeGrants) {
        if (existing.windowId !== request.windowId) continue;
        if (request.mode === 'write' || existing.mode === 'write') {
          if (!(request.mode === 'read' && existing.mode === 'read')) return true;
        }
      }
    }
    return false;
  }

  /**
   * Delegate a proposed effect to a worker: the worker gets a fresh effect
   * bound to its own principal and scope, with no inherited approval. Effects
   * outside its tool/workspace/window/network grant are denied before dispatch.
   */
  delegateEffect(agentId: string, effectInput: Effect): Effect {
    const record = this.workers.get(agentId);
    if (record === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${agentId}`);
    }
    if (record.sealed) {
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, `worker ${agentId} is sealed`);
    }
    const parsed = effectSchema.safeParse(effectInput);
    if (!parsed.success) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid delegated effect', {
        cause: parsed.error,
      });
    }
    return this.delegateEffectForRecord(record, parsed.data);
  }

  private delegateEffectForRecord(record: WorkerRecord, effect: Effect): Effect {
    if (record.sealed) {
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, `worker ${record.ref.agentId} is sealed`);
    }
    const grant = record.grant;
    if (!grant.scope.effects.includes(effect.kind) || !grant.tools.includes(effect.kind)) {
      throw workerCapabilityError(
        `worker ${record.ref.agentId} has no capability for ${effect.kind}`,
      );
    }
    if (effect.workspace !== undefined) {
      if (
        !grant.scope.workspaceRoots.some((root) => pathWithin(root, effect.workspace as string))
      ) {
        throw workerCapabilityError(`workspace ${effect.workspace} is outside the worker grant`);
      }
    }
    if (effect.cwdRealPath !== undefined) {
      if (
        !grant.scope.workspaceRoots.some((root) => pathWithin(root, effect.cwdRealPath as string))
      ) {
        throw workerCapabilityError(`cwd ${effect.cwdRealPath} is outside the worker grant`);
      }
    }
    if (effect.appId !== undefined && !grant.scope.appIds.includes(effect.appId)) {
      throw workerCapabilityError(`app ${effect.appId} is outside the worker grant`);
    }
    if (effect.resource.startsWith('window:')) {
      const windowId = effect.resource.slice('window:'.length);
      const windowGrant = grant.windows.find((candidate) => candidate.windowId === windowId);
      if (windowGrant === undefined) {
        throw workerCapabilityError(`window ${windowId} is outside the worker grant`);
      }
      if (effect.risk !== 'readOnly' && windowGrant.mode !== 'write') {
        throw workerCapabilityError(`window ${windowId} is read-only for this worker`);
      }
    }
    if (/^https?:\/\//i.test(effect.resource)) {
      let origin: string;
      try {
        origin = new URL(effect.resource).origin;
      } catch {
        throw workerCapabilityError('invalid network resource');
      }
      if (!grant.scope.networkOrigins.includes(origin)) {
        throw workerCapabilityError(`network origin ${origin} is outside the worker grant`);
      }
    }
    const {
      authorizationRef: _authRef,
      planApproved: _plan,
      modelReportedRisk: _risk,
      ...rest
    } = effect;
    const parent: EffectPrincipal = {
      runId: record.grant.runId,
      agentId: record.grant.parentAgentId,
    };
    const delegated = effectSchema.parse({
      ...rest,
      id: (this.options.effectIdFactory ?? (() => `worker-effect-${randomUUID()}`))(),
      runId: record.grant.runId,
      agentId: record.ref.agentId,
      scopeRev: grant.scope.rev,
      parent: {
        runId: parent.runId,
        agentId: parent.agentId,
        ...(effect.parent?.stepId === undefined ? {} : { stepId: effect.parent.stepId }),
      },
    });
    this.emit(record, (base) => ({
      ...base,
      type: 'worker.effect.delegated' as const,
      effectId: delegated.id,
      kind: delegated.kind,
      resource: delegated.resource,
      risk: delegated.risk,
    }));
    return delegated;
  }

  /* ------------------------------------------------------- outputs / claims */

  /** First claim for an output slot becomes its only merge writer. */
  claimMergeWriter(agentId: string, outputKey: string): string {
    const record = this.workers.get(agentId);
    if (record === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${agentId}`);
    }
    if (outputKey.length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'output key must not be empty');
    }
    const existing = this.mergeWriters.get(outputKey);
    if (existing !== undefined && existing !== agentId) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `output ${outputKey} already has merge writer ${existing}`,
        { detail: 'output_merge_writer_exists' },
      );
    }
    this.mergeWriters.set(outputKey, agentId);
    return agentId;
  }

  /**
   * Record one worker's claim for an output slot. A second writer or differing
   * evidence never overwrites the first: both claims stay and conflict is
   * returned to the parent for review.
   */
  submitOutputClaim(
    agentId: string,
    input: {
      outputKey: string;
      summary: string;
      contentHash?: string;
      evidenceRefs: readonly EvidenceRef[];
    },
  ): OutputClaimResult {
    const record = this.workers.get(agentId);
    if (record === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${agentId}`);
    }
    const existing = this.outputClaims.filter((claim) => claim.outputKey === input.outputKey);
    const sameClaim = existing.find(
      (claim) =>
        claim.agentId === agentId &&
        claim.summary === input.summary &&
        claim.contentHash === input.contentHash &&
        JSON.stringify(claim.evidenceRefs) === JSON.stringify(input.evidenceRefs),
    );
    if (existing.length === 0) {
      this.mergeWriters.set(input.outputKey, agentId);
      const claim = workerOutputClaimSchema.parse({
        claimId: (this.options.claimIdFactory ?? (() => `claim-${randomUUID()}`))(),
        runId: this.options.runId,
        outputKey: input.outputKey,
        agentId,
        summary: input.summary,
        ...(input.contentHash === undefined ? {} : { contentHash: input.contentHash }),
        evidenceRefs: [...input.evidenceRefs],
        status: 'proposed',
        createdAt: new Date(this.clock.now()).toISOString(),
      });
      this.outputClaims.push(claim);
      this.emitClaim(record, claim);
      return outputClaimResultSchema.parse({ accepted: true, claim });
    }
    if (sameClaim !== undefined && existing.length === 1) {
      return outputClaimResultSchema.parse({ accepted: true, claim: sameClaim });
    }
    const writer = this.mergeWriters.get(input.outputKey);
    const claimed = workerOutputClaimSchema.parse({
      claimId: (this.options.claimIdFactory ?? (() => `claim-${randomUUID()}`))(),
      runId: this.options.runId,
      outputKey: input.outputKey,
      agentId,
      summary: input.summary,
      ...(input.contentHash === undefined ? {} : { contentHash: input.contentHash }),
      evidenceRefs: [...input.evidenceRefs],
      status: 'conflict',
      createdAt: new Date(this.clock.now()).toISOString(),
    });
    for (const claim of existing) {
      if (claim.agentId !== agentId || writer !== agentId) claim.status = 'conflict';
    }
    this.outputClaims.push(claimed);
    const conflicts = this.outputClaims
      .filter((claim) => claim.outputKey === input.outputKey)
      .map((claim) => ({ ...claim, evidenceRefs: [...claim.evidenceRefs] }));
    this.emitClaim(record, claimed);
    return outputClaimResultSchema.parse({
      accepted: false,
      code: 'conflict',
      conflicts,
      requiresParentReview: true,
    });
  }

  collectChildEvidence(childAgentIds: readonly string[]): WorkerEvidenceSource[] {
    const sources: WorkerEvidenceSource[] = [];
    for (const childId of childAgentIds) {
      const record = this.workers.get(childId);
      if (record === undefined) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${childId}`);
      }
      sources.push({
        agentId: childId,
        evidenceRefs: [...record.node.evidenceRefs],
        attemptIds: [...record.node.attemptIds],
        unresolved: [...record.node.unresolved],
      });
    }
    return sources;
  }

  /**
   * Parent agent's merged summary claim. Every cited evidence ref must come
   * from the cited children; conflicting output for the same slot is surfaced
   * as `conflict_reviewed`, never silently overwritten.
   */
  recordParentSummaryClaim(input: {
    statement: string;
    childAgentIds: readonly string[];
    evidenceRefs: readonly EvidenceRef[];
    attemptIds?: readonly string[];
    unresolved?: readonly string[];
    outputKey?: string;
  }): ParentSummaryClaim {
    if (input.statement.trim().length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'summary claim needs a statement');
    }
    if (input.childAgentIds.length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'summary claim needs a child source');
    }
    if (input.evidenceRefs.length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'summary claim needs evidence');
    }
    const childRecords: WorkerRecord[] = [];
    for (const childId of input.childAgentIds) {
      const record = this.workers.get(childId);
      if (record === undefined) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown worker ${childId}`);
      }
      if (!this.isDescendant(record, this.options.parentAgentId)) {
        throw new CapyAgentError(
          ERROR.AUTHORIZATION_REQUIRED,
          `worker ${childId} is not a child of ${this.options.parentAgentId}`,
        );
      }
      if (!record.finalized) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `worker ${childId} is still active; join it before claiming a summary`,
        );
      }
      childRecords.push(record);
    }
    const childEvidence = childRecords.flatMap((record) => record.node.evidenceRefs);
    const evidenceKeys = new Set(childEvidence.map((ref) => JSON.stringify(ref)));
    for (const ref of input.evidenceRefs) {
      if (!evidenceKeys.has(JSON.stringify(ref))) {
        throw new CapyAgentError(
          ERROR.AUTHORIZATION_REQUIRED,
          'parent summary evidence must come from the cited children',
        );
      }
    }
    const conflicts =
      input.outputKey === undefined
        ? []
        : this.outputClaims
            .filter((claim) => claim.outputKey === input.outputKey)
            .map((claim) => ({ ...claim, evidenceRefs: [...claim.evidenceRefs] }));
    const hasConflict =
      conflicts.length > 1 || conflicts.some((claim) => claim.status === 'conflict');
    const traceIds = childRecords.map((record) => record.grant.traceId);
    const claim = parentSummaryClaimSchema.parse({
      claimId: (this.options.claimIdFactory ?? (() => `claim-${randomUUID()}`))(),
      runId: this.options.runId,
      agentId: this.options.parentAgentId,
      childAgentIds: [...input.childAgentIds],
      traceIds,
      evidenceRefs: [...input.evidenceRefs],
      attemptIds: mergeStrings(
        childRecords.flatMap((record) => record.node.attemptIds),
        input.attemptIds ?? [],
      ),
      unresolved: mergeStrings(
        childRecords.flatMap((record) => record.node.unresolved),
        input.unresolved ?? [],
      ),
      statement: input.statement,
      ...(input.outputKey === undefined ? {} : { outputKey: input.outputKey }),
      status: hasConflict ? 'conflict_reviewed' : 'recorded',
      conflicts,
      createdAt: new Date(this.clock.now()).toISOString(),
    });
    this.parentSummaries.push(claim);
    this.emitParentSummary(claim);
    return claim;
  }

  private isDescendant(record: WorkerRecord, ancestorId: string): boolean {
    let current: WorkerRecord | undefined = record;
    const seen = new Set<string>();
    while (current !== undefined) {
      if (current.ref.parentAgentId === ancestorId) return true;
      if (seen.has(current.ref.agentId)) return false;
      seen.add(current.ref.agentId);
      current = this.workers.get(current.ref.parentAgentId);
    }
    return false;
  }

  /* ---------------------------------------------------------- tree / traces */

  tree(): WorkerTree {
    const now = this.clock.now();
    const workers = [...this.workers.values()].map((record) => {
      if (record.sealed) return workerNodeSchema.parse(record.node);
      return workerNodeSchema.parse({
        ...record.node,
        cost: {
          ...record.node.cost,
          durationMs: Math.max(0, Math.floor(now - record.startedAt)),
        },
      });
    });
    return workerTreeSchema.parse({
      schemaVersion: WORKER_SCHEMA_VERSION,
      runId: this.options.runId,
      rootAgentId: this.rootAgentId,
      maxParallel: this.maxParallel,
      maxDepth: this.maxDepth,
      generatedAt: new Date(now).toISOString(),
      activeWorkers: this.active,
      lateEffects: this.lateEffectCount,
      workers,
      outputClaims: this.outputClaims.map((claim) => ({
        ...claim,
        evidenceRefs: [...claim.evidenceRefs],
      })),
      parentSummaryClaims: this.parentSummaries.map((claim) => ({
        ...claim,
        evidenceRefs: [...claim.evidenceRefs],
        conflicts: claim.conflicts.map((conflict) => ({
          ...conflict,
          evidenceRefs: [...conflict.evidenceRefs],
        })),
      })),
    });
  }

  private emitSpawned(record: WorkerRecord): void {
    this.emit(record, (base) => ({
      ...base,
      type: 'worker.spawned' as const,
      role: record.ref.role,
      depth: record.ref.depth,
      grant: record.grant,
    }));
  }

  private emitFinished(record: WorkerRecord, result: WorkerResult): void {
    this.emit(record, (base) => ({
      ...base,
      type: 'worker.finished' as const,
      status: result.status,
      result,
      cost: record.node.cost,
    }));
  }

  private emitClaim(record: WorkerRecord, claim: WorkerOutputClaim): void {
    this.emit(record, (base) => ({ ...base, type: 'worker.claim.recorded' as const, claim }));
  }

  private emitParentSummary(claim: ParentSummaryClaim): void {
    this.emitRaw(
      workerTraceEventSchema.parse({
        schemaVersion: WORKER_SCHEMA_VERSION,
        seq: this.nextTraceSeq(),
        at: new Date(this.clock.now()).toISOString(),
        runId: this.options.runId,
        agentId: this.options.parentAgentId,
        parentAgentId: this.options.parentAgentId,
        traceId: this.parentTraceId,
        parentTraceId: this.parentTraceId,
        type: 'worker.claim.recorded',
        claim,
      }),
    );
  }

  private emit(
    record: WorkerRecord,
    build: (base: {
      schemaVersion: typeof WORKER_SCHEMA_VERSION;
      seq: number;
      at: string;
      runId: string;
      agentId: string;
      parentAgentId: string;
      traceId: string;
      parentTraceId: string;
    }) => unknown,
  ): void {
    const base = {
      schemaVersion: 1 as const,
      seq: this.nextTraceSeq(),
      at: new Date(this.clock.now()).toISOString(),
      runId: this.options.runId,
      agentId: record.ref.agentId,
      parentAgentId: record.ref.parentAgentId,
      traceId: record.ref.traceId,
      parentTraceId: record.ref.parentTraceId,
    };
    this.emitRaw(workerTraceEventSchema.parse(build(base)));
  }

  private emitRaw(event: WorkerTraceEvent): void {
    const parsed = workerTraceEventSchema.parse(event);
    this.traceLog.push(parsed);
    const sink = this.options.traceSink;
    if (sink === undefined) return;
    try {
      const result = sink(parsed);
      if (result !== undefined) void result.catch(() => undefined);
    } catch {
      // trace sink failures must not change execution outcome
    }
  }

  private nextTraceSeq(): number {
    this.traceSeq += 1;
    return this.traceSeq;
  }

  private detachAbortListener(): void {
    if (this.abortListener === undefined) return;
    this.options.signal?.removeEventListener('abort', this.abortListener);
  }
}

function authorizePositiveInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `${name} must be a positive integer`);
  }
  return value;
}

function authorizeNonNegativeInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `${name} must be a non-negative integer`,
    );
  }
  return value;
}
