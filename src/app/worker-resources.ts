import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { InputAction, InputReceipt } from '../contracts/device.js';
import type { Effect } from '../contracts/effect.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { Scope } from '../contracts/execution.js';
import {
  type LeaseMode,
  leaseModeSchema,
  type Owner,
  ownerSchema,
} from '../contracts/execution.js';
import type {
  LeaseFailureCode,
  LeaseResult,
  WindowKey,
  WindowLease,
} from '../contracts/run-context.js';
import type {
  WorkerEffectResult,
  WorkerGrant,
  WorkerRef,
  WorkerWindowGrant,
} from '../contracts/worker.js';
import type { Clock } from '../core/loop/ports.js';
import { DesktopCoordinator, stableWindowSortKey } from './desktop-coordinator.js';
import type { WorkerBroker, WorkerPoolResourceHooks } from './worker-pool.js';

/**
 * Subagent resource authority (0.2.0, T20).
 *
 * Host-side broker that gives every authenticated worker channel its own
 * server-derived owner/scope/window grants and arbitrates the shared desktop:
 *
 * - Window leases go through the T11 `DesktopCoordinator` (SQLite, cross-host,
 *   read-share/write-exclusive, generation-checked, FCFS and TTL-bounded).
 * - Workspace locks and foreground tokens use the same FCFS/cancel/timeout
 *   discipline in-process; multi-resource claims are ordered by stable key and
 *   rolled back all-or-nothing.
 * - A worker can only act through its own channel: it cannot borrow the
 *   parent's identity/leases, a sibling's lease, or an approval. Every action
 *   is appended to a strict `ownership.jsonl` record linking the independent
 *   grant to evidence.
 * - Cancel/disconnect seals dispatch first, then the host cancels/releases
 *   pressed input (T13 `InputSession`), leases, workspace locks and foreground;
 *   a resumed process must re-register and re-claim fresh leases.
 */

export const OWNERSHIP_LOG_FILE = 'ownership.jsonl';
export const WORKSPACE_LOCK_TTL_MS = 30_000;
export const WORKER_FOREGROUND_WAIT_MS = 5_000;

export type WorkerResourceTarget = {
  readonly targetId: string;
  readonly windowKey: WindowKey;
  /** Capability window id; defaults to `targetId` when omitted. */
  readonly windowId?: string;
  readonly workspaceRoot?: string;
  readonly label?: string;
};

export type WorkerTargetResolver = (
  targetId: string,
) => WorkerResourceTarget | undefined | Promise<WorkerResourceTarget | undefined>;

export type WorkerTargetSource =
  | WorkerTargetResolver
  | readonly WorkerResourceTarget[]
  | ReadonlyMap<string, WindowKey | WorkerResourceTarget>;

export type WorkerProcessProbe = (pid: number) =>
  | Promise<{
      readonly pid: number;
      readonly name?: string;
      readonly processStartedAt?: string;
    } | null>
  | { readonly pid: number; readonly name?: string; readonly processStartedAt?: string }
  | null;

export type WorkerProcessCheck =
  | {
      readonly ok: true;
      readonly pid: number;
      readonly processStartedAt: string;
      readonly name?: string;
    }
  | { readonly ok: false; readonly code: LeaseFailureCode };

export type WorkspaceLease = {
  readonly lockId: string;
  readonly workspaceRoot: string;
  readonly owner: Owner;
  readonly mode: LeaseMode;
  readonly acquiredAt: string;
  readonly expiresAt: string;
};

export type WorkspaceLeaseResult =
  | { readonly ok: true; readonly lease: WorkspaceLease }
  | { readonly ok: false; readonly code: LeaseFailureCode };

export type WorkerResourceRequest =
  | { readonly targetId: string; readonly mode: LeaseMode; readonly kind?: 'window' }
  | { readonly kind: 'workspace'; readonly workspaceRoot: string; readonly mode: LeaseMode };

export type WorkerResourceBatchResult =
  | {
      readonly ok: true;
      readonly leases: readonly WindowLease[];
      readonly workspaceLocks: readonly WorkspaceLease[];
    }
  | { readonly ok: false; readonly code: LeaseFailureCode };

export type WorkerInputSessionLike = {
  readonly pressedCount: number;
  cancel(): void;
  releaseAll(): Promise<void>;
  perform(action: InputAction, lease: WindowLease, signal?: AbortSignal): Promise<InputReceipt>;
};

export type AgentRegistrationInput = {
  readonly owner: Owner;
  readonly scope: Scope;
  readonly windows: readonly WorkerWindowGrant[];
  readonly authorizationRef?: string;
  readonly parentAgentId?: string;
  readonly depth?: number;
};

export type WorkerResourceManagerOptions = {
  readonly coordinator?: DesktopCoordinator;
  readonly targets?: WorkerTargetSource;
  readonly clock?: Clock;
  readonly waitTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly workspaceLockTtlMs?: number;
  readonly ownershipLogPath?: string;
  readonly processProbe?: WorkerProcessProbe;
};

export type OwnershipAction =
  | 'register'
  | 'acquire'
  | 'acquire_many'
  | 'switch'
  | 'release'
  | 'foreground.acquire'
  | 'foreground.verify'
  | 'foreground.release'
  | 'input'
  | 'workspace.acquire'
  | 'workspace.release'
  | 'process.check'
  | 'effect'
  | 'deny'
  | 'cancel'
  | 'cleanup';

export const ownershipRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  action: z.enum([
    'register',
    'acquire',
    'acquire_many',
    'switch',
    'release',
    'foreground.acquire',
    'foreground.verify',
    'foreground.release',
    'input',
    'workspace.acquire',
    'workspace.release',
    'process.check',
    'effect',
    'deny',
    'cancel',
    'cleanup',
  ]),
  agentId: z.string().min(1),
  owner: ownerSchema,
  authorizationRef: z.string().min(1),
  scopeRev: z.number().int().nonnegative(),
  ok: z.boolean(),
  code: z.string().min(1).optional(),
  targetId: z.string().min(1).optional(),
  leaseId: z.string().min(1).optional(),
  lockId: z.string().min(1).optional(),
  mode: leaseModeSchema.optional(),
  workspaceRoot: z.string().min(1).optional(),
  evidenceRefs: z.array(z.string().min(1)).min(1),
  summary: z.string().optional(),
});
export type OwnershipRecord = z.infer<typeof ownershipRecordSchema>;

export type ResourceMetrics = {
  readonly activeAgents: number;
  readonly activeLeases: number;
  readonly workspaceLocks: number;
  readonly heldInputs: number;
  readonly foregroundWriters: number;
  readonly maxForegroundWriters: number;
  readonly queuedForeground: number;
};

type Registration = {
  readonly kind: 'parent' | 'worker';
  readonly owner: Owner;
  readonly scope: Scope;
  readonly windows: readonly WorkerWindowGrant[];
  readonly authorizationRef: string;
  readonly parentAgentId?: string;
  readonly depth?: number;
  readonly epoch: number;
};

type AgentStatus = 'active' | 'cancelled' | 'terminal';

type HeldLease = {
  readonly lease: WindowLease;
  readonly target: WorkerResourceTarget;
  readonly workspaceLockId?: string;
};

type HeldWorkspaceLock = {
  readonly lease: WorkspaceLease;
  readonly tokenId: string;
};

type ForegroundHold = {
  readonly leaseId: string;
  readonly desktopId: string;
  readonly windowKey: WindowKey;
  readonly queueToken: string;
};

type AgentState = {
  readonly registration: Registration;
  status: AgentStatus;
  readonly abort: AbortController;
  readonly leases: Map<string, HeldLease>;
  readonly workspaceLocks: Map<string, HeldWorkspaceLock>;
  readonly foregrounds: Map<string, ForegroundHold>;
  readonly inFlightInputs: Set<Promise<unknown>>;
  inputSession: WorkerInputSessionLike | undefined;
};

type Waiter = {
  readonly ticket: number;
  readonly owner: Owner;
  readonly mode: LeaseMode;
  settled: boolean;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
  readonly signal?: AbortSignal;
  resolve(result: QueueGrantResult): void;
};

type QueueGrantResult =
  | { readonly ok: true; readonly tokenId: string; readonly expiresAt: string }
  | { readonly ok: false; readonly code: LeaseFailureCode };

type QueueHolder = {
  readonly tokenId: string;
  readonly owner: Owner;
  readonly mode: LeaseMode;
  readonly expiresMs: number;
};

function sameOwner(a: Owner, b: Owner): boolean {
  return a.runId === b.runId && a.agentId === b.agentId;
}

function failure(code: LeaseFailureCode): LeaseResult {
  return { ok: false, code };
}

function workspaceFailure(code: LeaseFailureCode): WorkspaceLeaseResult {
  return { ok: false, code };
}

function isWindowKey(value: WindowKey | WorkerResourceTarget): value is WindowKey {
  return 'hwndHex' in value && 'desktopId' in value;
}

function canonicalWorkspace(root: string): string {
  return resolve(root);
}

function workspaceWithin(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function linkSignals(...inputs: ReadonlyArray<AbortSignal | undefined>): {
  readonly signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
  for (const signal of inputs) {
    if (signal === undefined) continue;
    if (signal.aborted) {
      controller.abort(signal.reason);
      continue;
    }
    const listener = (): void => controller.abort(signal.reason);
    signal.addEventListener('abort', listener, { once: true });
    listeners.push({ signal, listener });
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const entry of listeners) entry.signal.removeEventListener('abort', entry.listener);
      listeners.length = 0;
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolvePromise) => {
    if (signal.aborted) {
      resolvePromise(false);
      return;
    }
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolvePromise(value);
    };
    const onAbort = (): void => done(false);
    const timer = setTimeout(() => done(true), Math.max(1, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Small FIFO read/write lock queue shared by workspace locks and foreground
 * tokens. Strict ticket order prevents writer starvation; every wait is
 * bounded by the configured timeout and cancellable through an AbortSignal.
 */
class FairLockQueue {
  private readonly queues = new Map<string, Waiter[]>();
  private readonly holders = new Map<string, QueueHolder[]>();
  private readonly waitTimeoutMs: number;
  private readonly ttlMs: number;
  private readonly clock: () => number;
  private ticket = 0;
  private closed = false;

  constructor(options: { waitTimeoutMs: number; ttlMs: number; clock: () => number }) {
    this.waitTimeoutMs = options.waitTimeoutMs;
    this.ttlMs = options.ttlMs;
    this.clock = options.clock;
  }

  acquire(
    key: string,
    owner: Owner,
    mode: LeaseMode,
    signal?: AbortSignal,
  ): Promise<QueueGrantResult> {
    if (this.closed || signal?.aborted === true) {
      return Promise.resolve({ ok: false, code: 'cancelled' });
    }
    const queue = this.queues.get(key) ?? [];
    this.queues.set(key, queue);
    this.ticket += 1;
    return new Promise<QueueGrantResult>((resolvePromise) => {
      const waiter: Waiter = {
        ticket: this.ticket,
        owner,
        mode,
        settled: false,
        resolve: resolvePromise,
        ...(signal === undefined ? {} : { signal }),
      };
      const finish = (result: QueueGrantResult): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        if (waiter.onAbort !== undefined && waiter.signal !== undefined) {
          waiter.signal.removeEventListener('abort', waiter.onAbort);
        }
        const current = this.queues.get(key);
        if (current !== undefined) {
          const index = current.indexOf(waiter);
          if (index >= 0) current.splice(index, 1);
          if (current.length === 0) this.queues.delete(key);
        }
        waiter.resolve(result);
        this.pump(key);
      };
      waiter.timer = setTimeout(() => finish({ ok: false, code: 'busy' }), this.waitTimeoutMs);
      if (signal !== undefined) {
        waiter.onAbort = (): void => finish({ ok: false, code: 'cancelled' });
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      queue.push(waiter);
      this.pump(key);
    });
  }

  release(key: string, tokenId: string): boolean {
    const holders = this.holders.get(key);
    if (holders === undefined) return false;
    const index = holders.findIndex((holder) => holder.tokenId === tokenId);
    if (index < 0) return false;
    holders.splice(index, 1);
    if (holders.length === 0) this.holders.delete(key);
    this.pump(key);
    return true;
  }

  releaseOwner(owner: Owner | string, keyPrefix?: string): number {
    let removed = 0;
    for (const [key, holders] of [...this.holders]) {
      if (keyPrefix !== undefined && !key.startsWith(keyPrefix)) continue;
      const kept = holders.filter((holder) => {
        const match =
          typeof owner === 'string' ? holder.owner.runId === owner : sameOwner(holder.owner, owner);
        if (match) removed += 1;
        return !match;
      });
      if (kept.length === 0) this.holders.delete(key);
      else this.holders.set(key, kept);
      if (kept.length !== holders.length) this.pump(key);
    }
    return removed;
  }

  holderCount(key: string): number {
    this.purgeExpired(key);
    return this.holders.get(key)?.length ?? 0;
  }

  waiterCount(key: string): number {
    return this.queues.get(key)?.length ?? 0;
  }

  totalWaiters(prefix?: string): number {
    let total = 0;
    for (const [key, queue] of this.queues) {
      if (prefix !== undefined && !key.startsWith(prefix)) continue;
      total += queue.length;
    }
    return total;
  }

  hasHolder(key: string, owner: Owner): boolean {
    this.purgeExpired(key);
    return (this.holders.get(key) ?? []).some((holder) => sameOwner(holder.owner, owner));
  }

  close(): void {
    this.closed = true;
    for (const [key, queue] of [...this.queues]) {
      for (const waiter of [...queue]) {
        if (waiter.settled) continue;
        waiter.settled = true;
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        if (waiter.onAbort !== undefined && waiter.signal !== undefined) {
          waiter.signal.removeEventListener('abort', waiter.onAbort);
        }
        waiter.resolve({ ok: false, code: 'cancelled' });
      }
      this.queues.delete(key);
    }
    this.holders.clear();
  }

  private pump(key: string): void {
    if (this.closed) return;
    this.purgeExpired(key);
    const queue = this.queues.get(key);
    if (queue === undefined) return;
    for (;;) {
      const head = queue[0];
      if (head === undefined) return;
      if (head.settled) {
        queue.shift();
        continue;
      }
      if (!this.canGrant(key, head)) return;
      queue.shift();
      head.settled = true;
      if (head.timer !== undefined) clearTimeout(head.timer);
      if (head.onAbort !== undefined && head.signal !== undefined) {
        head.signal.removeEventListener('abort', head.onAbort);
      }
      const tokenId = randomUUID();
      const now = this.clock();
      const expiresMs = now + this.ttlMs;
      const holders = this.holders.get(key) ?? [];
      holders.push({ tokenId, owner: head.owner, mode: head.mode, expiresMs });
      this.holders.set(key, holders);
      head.resolve({
        ok: true,
        tokenId,
        expiresAt: new Date(expiresMs).toISOString(),
      });
    }
  }

  private canGrant(key: string, waiter: Waiter): boolean {
    const holders = this.holders.get(key) ?? [];
    if (waiter.mode === 'write') {
      // Reentrant for the same owner (read -> write upgrade keeps its read
      // holder until the swap completes); every other owner conflicts.
      return holders.every((holder) => sameOwner(holder.owner, waiter.owner));
    }
    return holders.every(
      (holder) => holder.mode !== 'write' || sameOwner(holder.owner, waiter.owner),
    );
  }

  private purgeExpired(key: string): void {
    const holders = this.holders.get(key);
    if (holders === undefined) return;
    const now = this.clock();
    const live = holders.filter((holder) => holder.expiresMs > now);
    if (live.length === 0) this.holders.delete(key);
    else if (live.length !== holders.length) this.holders.set(key, live);
  }
}

class TargetDirectory {
  private readonly resolver: WorkerTargetResolver | undefined;
  private readonly entries = new Map<string, WorkerResourceTarget>();
  private readonly cache = new Map<string, WorkerResourceTarget>();

  constructor(source: WorkerTargetSource | undefined) {
    if (source === undefined) return;
    if (typeof source === 'function') {
      this.resolver = source;
      return;
    }
    if (Array.isArray(source)) {
      for (const entry of source as readonly WorkerResourceTarget[]) {
        this.entries.set(entry.targetId, entry);
      }
      return;
    }
    const map = source as ReadonlyMap<string, WindowKey | WorkerResourceTarget>;
    for (const [targetId, entry] of map.entries()) {
      this.entries.set(targetId, isWindowKey(entry) ? { targetId, windowKey: entry } : entry);
    }
  }

  async resolve(targetId: string): Promise<WorkerResourceTarget | undefined> {
    if (this.resolver === undefined) return this.entries.get(targetId);
    const cached = this.cache.get(targetId);
    if (cached !== undefined) return cached;
    const found = await this.resolver(targetId);
    if (found !== undefined) this.cache.set(targetId, found);
    return found;
  }

  async list(): Promise<WorkerResourceTarget[]> {
    if (this.resolver !== undefined) return [...this.cache.values()];
    return [...this.entries.values()];
  }

  clear(): void {
    this.cache.clear();
  }
}

export class WorkerResourceManager {
  private readonly coordinator: DesktopCoordinator;
  private readonly targets: TargetDirectory;
  private readonly clock: Clock;
  private readonly waitTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly workspaceLockTtlMs: number;
  private readonly ownershipLogPath: string | undefined;
  private readonly processProbe: WorkerProcessProbe | undefined;
  private readonly queue: FairLockQueue;
  private readonly agents = new Map<string, AgentState>();
  private readonly registrations = new Map<string, Registration>();
  private readonly records: OwnershipRecord[] = [];
  private seq = 0;
  private epoch = 0;
  private maxForegroundWriters = 0;
  private foregroundWriters = 0;
  private logPrepared = false;
  private closed = false;

  constructor(options: WorkerResourceManagerOptions = {}) {
    this.coordinator = options.coordinator ?? new DesktopCoordinator();
    this.targets = new TargetDirectory(options.targets);
    this.clock = options.clock ?? { now: () => Date.now() };
    this.waitTimeoutMs = Math.max(1, options.waitTimeoutMs ?? WORKER_FOREGROUND_WAIT_MS);
    this.pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 10);
    this.workspaceLockTtlMs = Math.max(1, options.workspaceLockTtlMs ?? WORKSPACE_LOCK_TTL_MS);
    this.ownershipLogPath = options.ownershipLogPath;
    this.processProbe = options.processProbe;
    this.queue = new FairLockQueue({
      waitTimeoutMs: this.waitTimeoutMs,
      ttlMs: this.workspaceLockTtlMs,
      clock: () => this.clock.now(),
    });
  }

  /** Make this manager the target of the module-level `acquireWorkerLease`. */
  activate(): this {
    activeManager = this;
    return this;
  }

  openParentChannel(input: AgentRegistrationInput): WorkerResourceChannel {
    const state = this.openAgent('parent', input);
    return new WorkerResourceChannel(this, state);
  }

  openWorkerChannel(input: AgentRegistrationInput): WorkerResourceChannel {
    const state = this.openAgent('worker', input);
    return new WorkerResourceChannel(this, state);
  }

  /** Derive the authenticated channel and owner from a T19 worker grant. */
  openWorkerGrantChannel(grant: WorkerGrant): WorkerResourceChannel {
    const existing = this.agents.get(grant.agentId);
    if (
      existing !== undefined &&
      existing.status === 'active' &&
      existing.registration.kind === 'worker' &&
      sameOwner(existing.registration.owner, { runId: grant.runId, agentId: grant.agentId })
    ) {
      return new WorkerResourceChannel(this, existing);
    }
    const state = this.openAgent('worker', {
      owner: { runId: grant.runId, agentId: grant.agentId },
      scope: grant.scope,
      windows: grant.windows,
      authorizationRef: `worker-grant:${grant.traceId}`,
      parentAgentId: grant.parentAgentId,
      depth: grant.depth,
    });
    return new WorkerResourceChannel(this, state);
  }

  /** Idempotent registration used by WorkerPool lifecycle hooks. */
  bindGrant(grant: WorkerGrant): WorkerResourceChannel {
    return this.openWorkerGrantChannel(grant);
  }

  /**
   * Spec'd entry point (T20): resolves through T11 for a registered worker
   * owner. Unknown/parent/terminal owners are refused before any lease.
   */
  async acquireWorkerLease(
    owner: Owner,
    targetId: string,
    mode: LeaseMode,
    signal: AbortSignal,
  ): Promise<LeaseResult> {
    const state = this.agents.get(owner.agentId);
    if (
      state === undefined ||
      state.registration.kind !== 'worker' ||
      !sameOwner(state.registration.owner, owner)
    ) {
      this.recordFailure({
        action: 'deny',
        owner,
        authorizationRef: 'unregistered-owner',
        scopeRev: 0,
        code: 'denied',
        summary: 'acquireWorkerLease requires an authenticated worker channel',
        evidenceRefs: [`deny:acquireWorkerLease:${owner.runId}:${owner.agentId}`],
      });
      return failure('denied');
    }
    return new WorkerResourceChannel(this, state).acquire(targetId, mode, signal);
  }

  channelFor(agentId: string): WorkerResourceChannel | undefined {
    const state = this.agents.get(agentId);
    return state === undefined ? undefined : new WorkerResourceChannel(this, state);
  }

  /** Lifecycle hooks for T19 `WorkerPoolOptions.resourceHooks`. */
  poolHooks(): WorkerPoolResourceHooks {
    return {
      onSpawned: ({ grant }) => {
        this.bindGrant(grant);
      },
      onEnding: async ({ ref }) => {
        await this.finishAgent(ref.agentId, 'terminal');
      },
    };
  }

  /** Cancel/cleanup on worker exit, timeout, stop or parent revoke. */
  async finishAgent(
    agentId: string,
    status: 'cancelled' | 'terminal' = 'terminal',
  ): Promise<number> {
    return this.cleanupAgent(agentId, status, status === 'cancelled' ? 'cancelled' : 'finished');
  }

  async cancelAgent(agentId: string, reason = 'parent_cancel'): Promise<number> {
    return this.cleanupAgent(agentId, 'cancelled', reason);
  }

  /**
   * Seal dispatch first, then release pressed input, foreground, workspace
   * locks and finally the window leases. Idempotent; a resumed process must
   * open a new channel and re-claim.
   */
  async cleanupAgent(agentId: string, status: AgentStatus, reason: string): Promise<number> {
    const state = this.agents.get(agentId);
    if (state === undefined) return 0;
    const already = state.status !== 'active';
    state.status = status;
    if (!state.abort.signal.aborted) state.abort.abort(reason);
    const releasedInputs = await this.drainInput(agentId);
    let released = 0;
    for (const leaseId of [...state.foregrounds.keys()]) {
      await this.releaseForegroundHold(state, leaseId, false);
    }
    for (const [leaseId, held] of [...state.leases]) {
      const ok = await this.coordinator.release(state.registration.owner, leaseId);
      if (ok) released += 1;
      if (held.workspaceLockId !== undefined) {
        this.releaseWorkspaceToken(state, held.workspaceLockId);
      }
      state.leases.delete(leaseId);
    }
    for (const [lockId, lock] of [...state.workspaceLocks]) {
      this.queue.release(`workspace\u0000${lock.lease.workspaceRoot}`, lock.tokenId);
      state.workspaceLocks.delete(lockId);
    }
    const remaining = await this.coordinator.releaseOwner(state.registration.owner).catch(() => 0);
    released += remaining;
    state.inputSession = undefined;
    this.recordSafe({
      action: already ? 'cleanup' : status === 'cancelled' ? 'cancel' : 'cleanup',
      owner: state.registration.owner,
      authorizationRef: state.registration.authorizationRef,
      scopeRev: state.registration.scope.rev,
      ok: true,
      evidenceRefs: [`cleanup:${agentId}:${reason}:released=${released}:inputs=${releasedInputs}`],
      summary: reason,
    });
    return released;
  }

  async cancelAll(reason = 'parent_cancel'): Promise<number> {
    let total = 0;
    for (const agentId of [...this.agents.keys()]) {
      const state = this.agents.get(agentId);
      if (state?.status !== 'active') continue;
      total += await this.cleanupAgent(agentId, 'cancelled', reason);
    }
    return total;
  }

  async acquireForeground(
    agentId: string,
    leaseId: string,
    targetId: string | undefined,
    signal: AbortSignal,
  ): Promise<LeaseResult> {
    const state = this.requireAgent(agentId);
    if (state === undefined) return failure('denied');
    return this.acquireForegroundInternal(state, leaseId, targetId, signal);
  }

  async verifyForeground(
    agentId: string,
    leaseId: string,
    targetId: string | undefined,
    signal: AbortSignal,
  ): Promise<LeaseResult> {
    const state = this.agents.get(agentId);
    if (state === undefined || state.status !== 'active') return failure('denied');
    return this.verifyForegroundInternal(state, leaseId, targetId, signal);
  }

  async releaseForeground(agentId: string, leaseId?: string): Promise<number> {
    const state = this.agents.get(agentId);
    if (state === undefined) return 0;
    const ids = leaseId === undefined ? [...state.foregrounds.keys()] : [leaseId];
    let released = 0;
    for (const id of ids) {
      if (await this.releaseForegroundHold(state, id, true)) released += 1;
    }
    return released;
  }

  async performInput(
    agentId: string,
    leaseId: string,
    action: InputAction,
    signal?: AbortSignal,
  ): Promise<InputReceipt> {
    const state = this.requireAgent(agentId);
    if (state === undefined) {
      throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, 'unknown or inactive worker channel');
    }
    const session = state.inputSession;
    if (session === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        'no input session attached to worker',
      );
    }
    const held = state.leases.get(leaseId);
    if (held === undefined) {
      this.recordFailure({
        action: 'deny',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'denied',
        leaseId,
        evidenceRefs: [`input:${leaseId}:denied`],
      });
      throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, 'lease does not belong to worker');
    }
    if (held.lease.mode !== 'write') {
      throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, 'input needs a write lease');
    }
    let acquiredHere = false;
    if (!state.foregrounds.has(leaseId)) {
      const foreground = await this.acquireForegroundInternal(
        state,
        leaseId,
        held.target.targetId,
        signal ?? state.abort.signal,
      );
      if (!foreground.ok) {
        throw new CapyAgentError(
          foreground.code === 'cancelled'
            ? ERROR.DEVICE_CANCELLED
            : foreground.code === 'denied'
              ? ERROR.AUTHORIZATION_REQUIRED
              : ERROR.DEVICE_BINDING_MISMATCH,
          `foreground refused (${foreground.code})`,
        );
      }
      acquiredHere = true;
    }
    const linked = linkSignals(state.abort.signal, signal);
    let task: Promise<InputReceipt> | undefined;
    try {
      const verified = await this.verifyForegroundInternal(
        state,
        leaseId,
        held.target.targetId,
        linked.signal,
      );
      if (!verified.ok) {
        throw new CapyAgentError(
          verified.code === 'cancelled' ? ERROR.DEVICE_CANCELLED : ERROR.AUTHORIZATION_REQUIRED,
          `foreground verification failed (${verified.code})`,
        );
      }
      task = session.perform(action, held.lease, linked.signal);
      state.inFlightInputs.add(task);
      const receipt = await task;
      this.record({
        action: 'input',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        ok: true,
        targetId: held.target.targetId,
        leaseId,
        mode: held.lease.mode,
        evidenceRefs: [
          `input:${receipt.actionKind}:${receipt.effect}:${receipt.at}`,
          ...(receipt.after?.frame ? [`frame:${receipt.after.frame.sha256}`] : []),
        ],
      });
      return receipt;
    } catch (error) {
      session.cancel();
      await session.releaseAll().catch(() => undefined);
      this.recordFailure({
        action: 'input',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'stale',
        targetId: held.target.targetId,
        leaseId,
        evidenceRefs: [`input:${leaseId}:${error instanceof Error ? error.name : 'error'}`],
      });
      throw error;
    } finally {
      if (task !== undefined) state.inFlightInputs.delete(task);
      linked.dispose();
      if (acquiredHere) await this.releaseForegroundHold(state, leaseId, true);
    }
  }

  attachInputSession(agentId: string, session: WorkerInputSessionLike): void {
    const state = this.requireAgent(agentId);
    if (state === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown agent ${agentId}`);
    }
    state.inputSession = session;
  }

  /**
   * Release this agent's conflicting write leases/locks before waiting for a
   * child that requests the same resources. Read leases are never released.
   */
  async releaseConflictingWrites(
    agentId: string,
    requests: readonly WorkerResourceRequest[],
  ): Promise<number> {
    const state = this.agents.get(agentId);
    if (state === undefined || state.status !== 'active') return 0;
    let released = 0;
    const windowTargets = new Set<string>();
    const workspaceRoots = new Set<string>();
    for (const request of requests) {
      if (request.kind === 'workspace') {
        workspaceRoots.add(canonicalWorkspace(request.workspaceRoot));
      } else {
        windowTargets.add(request.targetId);
        const target = await this.targets.resolve(request.targetId);
        if (target?.workspaceRoot !== undefined) {
          workspaceRoots.add(canonicalWorkspace(target.workspaceRoot));
        }
      }
    }
    for (const [leaseId, held] of [...state.leases]) {
      if (held.lease.mode !== 'write') continue;
      const windowHit =
        windowTargets.has(held.target.targetId) ||
        (held.target.windowId !== undefined && windowTargets.has(held.target.windowId));
      const workspaceHit =
        held.target.workspaceRoot !== undefined &&
        workspaceRoots.has(canonicalWorkspace(held.target.workspaceRoot));
      if (!windowHit && !workspaceHit) continue;
      if (await this.releaseLeaseInternal(state, leaseId, 'released for conflicting child')) {
        released += 1;
      }
    }
    for (const [lockId, lock] of [...state.workspaceLocks]) {
      if (lock.lease.mode !== 'write') continue;
      if (!workspaceRoots.has(canonicalWorkspace(lock.lease.workspaceRoot))) continue;
      this.releaseWorkspaceToken(state, lockId);
      released += 1;
    }
    return released;
  }

  /**
   * Wrap a T19 broker: each effect runs only after the worker's own resource
   * grant is checked. Window effects acquire/release a worker lease (and the
   * single foreground token for write effects); workspace effects take the
   * matching workspace lock. No parent authorization or handle is inherited.
   */
  createBroker(
    inner: WorkerBroker,
    options: {
      readonly foregroundForWrite?: boolean;
      readonly onEffect?: (event: {
        readonly worker: WorkerRef;
        readonly effect: Effect;
        readonly authorizationRef: string;
        readonly evidenceRefs: readonly string[];
        readonly ok: boolean;
      }) => void;
    } = {},
  ): WorkerBroker {
    const requireForeground = options.foregroundForWrite ?? true;
    return {
      decide: async (input) => {
        this.bindGrant(input.grant);
        return inner.decide(input);
      },
      executeEffect: async (input) => {
        const channel = this.bindGrant(input.grant);
        const state = this.agents.get(input.worker.agentId);
        if (state === undefined || state.status !== 'active') {
          return {
            ok: false,
            evidenceRefs: [],
            attemptIds: [],
            errorCode: ERROR.DEVICE_CANCELLED,
          };
        }
        const linked = linkSignals(state.abort.signal, input.signal);
        const evidence: string[] = [`effect:${input.effect.id}`];
        let windowLeaseId: string | undefined;
        let workspaceLockId: string | undefined;
        let foregroundHeld = false;
        try {
          if (input.effect.resource.startsWith('window:')) {
            const targetId = input.effect.resource.slice('window:'.length);
            const mode: LeaseMode = input.effect.risk === 'readOnly' ? 'read' : 'write';
            const existing = [...state.leases.values()].find((held) => {
              const id = held.target.windowId ?? held.target.targetId;
              return id === targetId && (mode === 'read' || held.lease.mode === 'write');
            });
            if (existing === undefined) {
              const acquired = await channel.acquire(targetId, mode, linked.signal);
              if (!acquired.ok) {
                this.recordFailure({
                  action: 'effect',
                  owner: state.registration.owner,
                  authorizationRef: state.registration.authorizationRef,
                  scopeRev: state.registration.scope.rev,
                  code: acquired.code,
                  targetId,
                  evidenceRefs: [`effect:${input.effect.id}:${acquired.code}`],
                });
                options.onEffect?.({
                  worker: input.worker,
                  effect: input.effect,
                  authorizationRef: state.registration.authorizationRef,
                  evidenceRefs: evidence,
                  ok: false,
                });
                return {
                  ok: false,
                  evidenceRefs: [],
                  attemptIds: [],
                  errorCode:
                    acquired.code === 'cancelled'
                      ? ERROR.DEVICE_CANCELLED
                      : acquired.code === 'denied'
                        ? ERROR.AUTHORIZATION_REQUIRED
                        : ERROR.DEVICE_BINDING_MISMATCH,
                };
              }
              windowLeaseId = acquired.lease.leaseId;
              evidence.push(`lease:${acquired.lease.leaseId}`);
              if (mode === 'write' && requireForeground) {
                const fg = await this.acquireForegroundInternal(
                  state,
                  acquired.lease.leaseId,
                  targetId,
                  linked.signal,
                );
                if (!fg.ok) {
                  await this.releaseLeaseInternal(
                    state,
                    acquired.lease.leaseId,
                    'foreground failed',
                  );
                  windowLeaseId = undefined;
                  return {
                    ok: false,
                    evidenceRefs: [],
                    attemptIds: [],
                    errorCode:
                      fg.code === 'cancelled'
                        ? ERROR.DEVICE_CANCELLED
                        : ERROR.AUTHORIZATION_REQUIRED,
                  };
                }
                foregroundHeld = true;
              }
            } else {
              windowLeaseId = existing.lease.leaseId;
              evidence.push(`lease:${existing.lease.leaseId}`);
              const verified = await this.coordinator.validate(
                state.registration.owner,
                existing.lease.leaseId,
                existing.lease.windowKey,
                { scopeRev: state.registration.scope.rev },
              );
              if (!verified.ok) {
                return {
                  ok: false,
                  evidenceRefs: [],
                  attemptIds: [],
                  errorCode: ERROR.DEVICE_BINDING_MISMATCH,
                };
              }
            }
          } else if (
            input.effect.workspace !== undefined &&
            state.registration.scope.workspaceRoots.some((root) =>
              workspaceWithin(root, input.effect.workspace as string),
            )
          ) {
            const mode: LeaseMode = input.effect.risk === 'readOnly' ? 'read' : 'write';
            const lockRoot = canonicalWorkspace(input.effect.workspace);
            const acquired = await this.acquireWorkspaceInternal(
              state,
              lockRoot,
              mode,
              linked.signal,
              false,
            );
            if (!acquired.ok) {
              return {
                ok: false,
                evidenceRefs: [],
                attemptIds: [],
                errorCode:
                  acquired.code === 'cancelled'
                    ? ERROR.DEVICE_CANCELLED
                    : ERROR.AUTHORIZATION_REQUIRED,
              };
            }
            workspaceLockId = acquired.lease.lockId;
            evidence.push(`workspace:${acquired.lease.lockId}`);
          }
          const result: WorkerEffectResult = await inner.executeEffect({
            ...input,
            signal: linked.signal,
          });
          const resultEvidence = result.evidenceRefs
            .map((ref) => `evidence:${ref.traceId}:${ref.stepId}`)
            .filter((ref) => ref.length > 0);
          this.recordSafe({
            action: 'effect',
            owner: state.registration.owner,
            authorizationRef: state.registration.authorizationRef,
            scopeRev: state.registration.scope.rev,
            ok: result.ok,
            ...(result.errorCode === undefined ? {} : { code: result.errorCode }),
            ...(input.effect.resource.startsWith('window:')
              ? { targetId: input.effect.resource.slice('window:'.length) }
              : {}),
            evidenceRefs: [...evidence, ...resultEvidence],
            summary: input.effect.kind,
          });
          options.onEffect?.({
            worker: input.worker,
            effect: input.effect,
            authorizationRef: state.registration.authorizationRef,
            evidenceRefs: [...evidence, ...resultEvidence],
            ok: result.ok,
          });
          return result;
        } finally {
          if (foregroundHeld && windowLeaseId !== undefined) {
            await this.releaseForegroundHold(state, windowLeaseId, true);
          }
          if (windowLeaseId !== undefined) {
            await this.releaseLeaseInternal(state, windowLeaseId, 'effect finished');
          }
          if (workspaceLockId !== undefined) {
            this.releaseWorkspaceToken(state, workspaceLockId);
          }
          linked.dispose();
        }
      },
    };
  }

  /* ------------------------------------------------------------ internals */

  private openAgent(kind: 'parent' | 'worker', input: AgentRegistrationInput): AgentState {
    if (this.closed) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'worker resources are closed');
    }
    const active = this.agents.get(input.owner.agentId);
    if (active !== undefined && active.status === 'active') {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `agent ${input.owner.agentId} already has an active resource channel`,
      );
    }
    this.epoch += 1;
    const authorizationRef =
      input.authorizationRef ??
      (kind === 'worker'
        ? `worker-grant:${input.owner.runId}:${input.owner.agentId}:${input.scope.rev}`
        : `parent-auth:${input.owner.runId}:${input.owner.agentId}:${input.scope.rev}`);
    const registration: Registration = {
      kind,
      owner: { ...input.owner },
      scope: input.scope,
      windows: input.windows,
      authorizationRef,
      ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
      ...(input.depth === undefined ? {} : { depth: input.depth }),
      epoch: this.epoch,
    };
    const state: AgentState = {
      registration,
      status: 'active',
      abort: new AbortController(),
      leases: new Map(),
      workspaceLocks: new Map(),
      foregrounds: new Map(),
      inFlightInputs: new Set(),
      inputSession: undefined,
    };
    this.agents.set(input.owner.agentId, state);
    this.registrations.set(`${input.owner.runId}\u0000${input.owner.agentId}`, registration);
    this.recordSafe({
      action: 'register',
      owner: registration.owner,
      authorizationRef: registration.authorizationRef,
      scopeRev: registration.scope.rev,
      ok: true,
      evidenceRefs: [`register:${kind}:${this.epoch}`],
      summary: `${kind} scope=${registration.scope.workspaceRoots.join(',')}`,
    });
    return state;
  }

  private requireAgent(agentId: string): AgentState | undefined {
    const state = this.agents.get(agentId);
    if (state === undefined || state.status !== 'active') return undefined;
    return state;
  }

  private async resolveTarget(targetId: string): Promise<WorkerResourceTarget | undefined> {
    return this.targets.resolve(targetId);
  }

  private effectiveWindowId(target: WorkerResourceTarget): string {
    return target.windowId ?? target.targetId;
  }

  private windowGrantAllowed(
    state: AgentState,
    target: WorkerResourceTarget,
    mode: LeaseMode,
  ): boolean {
    const windowId = this.effectiveWindowId(target);
    const grant = state.registration.windows.find((candidate) => candidate.windowId === windowId);
    if (grant === undefined) return false;
    return mode === 'read' || grant.mode === 'write';
  }

  private workspaceAllowed(state: AgentState, workspaceRoot: string): boolean {
    return state.registration.scope.workspaceRoots.some((root) =>
      workspaceWithin(root, workspaceRoot),
    );
  }

  private async acquireWindowInternal(
    state: AgentState,
    target: WorkerResourceTarget,
    mode: LeaseMode,
    signal: AbortSignal,
    options: { readonly acquireWorkspace: boolean } = { acquireWorkspace: true },
  ): Promise<LeaseResult> {
    if (state.status !== 'active')
      return failure(state.status === 'cancelled' ? 'cancelled' : 'denied');
    if (!this.windowGrantAllowed(state, target, mode)) {
      this.recordFailure({
        action: 'deny',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'denied',
        targetId: target.targetId,
        mode,
        evidenceRefs: [`deny:window-grant:${target.targetId}:${mode}`],
      });
      return failure('denied');
    }
    let workspaceLockId: string | undefined;
    if (options.acquireWorkspace && target.workspaceRoot !== undefined) {
      if (!this.workspaceAllowed(state, target.workspaceRoot)) {
        this.recordFailure({
          action: 'deny',
          owner: state.registration.owner,
          authorizationRef: state.registration.authorizationRef,
          scopeRev: state.registration.scope.rev,
          code: 'denied',
          targetId: target.targetId,
          workspaceRoot: target.workspaceRoot,
          evidenceRefs: [`deny:workspace-scope:${target.targetId}`],
        });
        return failure('denied');
      }
      const linked = linkSignals(state.abort.signal, signal);
      const lock = await this.acquireWorkspaceInternal(
        state,
        canonicalWorkspace(target.workspaceRoot),
        mode,
        linked.signal,
        true,
      );
      linked.dispose();
      if (!lock.ok) return failure(lock.code);
      workspaceLockId = lock.lease.lockId;
    }
    const linked = linkSignals(state.abort.signal, signal);
    const result = await this.coordinator.acquire(
      state.registration.owner,
      target.windowKey,
      mode,
      linked.signal,
      { scopeRev: state.registration.scope.rev },
    );
    linked.dispose();
    if (!result.ok) {
      if (workspaceLockId !== undefined) this.releaseWorkspaceToken(state, workspaceLockId);
      this.recordFailure({
        action: 'acquire',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: result.code,
        targetId: target.targetId,
        mode,
        ...(target.workspaceRoot === undefined ? {} : { workspaceRoot: target.workspaceRoot }),
        evidenceRefs: [`acquire:${target.targetId}:${result.code}`],
      });
      return result;
    }
    if (state.status !== 'active') {
      await this.coordinator
        .release(state.registration.owner, result.lease.leaseId)
        .catch(() => false);
      if (workspaceLockId !== undefined) this.releaseWorkspaceToken(state, workspaceLockId);
      return failure('cancelled');
    }
    const held: HeldLease = {
      lease: result.lease,
      target,
      ...(workspaceLockId === undefined ? {} : { workspaceLockId }),
    };
    state.leases.set(result.lease.leaseId, held);
    this.record({
      action: 'acquire',
      owner: state.registration.owner,
      authorizationRef: state.registration.authorizationRef,
      scopeRev: state.registration.scope.rev,
      ok: true,
      targetId: target.targetId,
      leaseId: result.lease.leaseId,
      mode,
      ...(target.workspaceRoot === undefined ? {} : { workspaceRoot: target.workspaceRoot }),
      ...(workspaceLockId === undefined ? {} : { lockId: workspaceLockId }),
      evidenceRefs: [
        `lease:${result.lease.leaseId}`,
        `window:${target.windowKey.hwndHex}:g${target.windowKey.generation}`,
      ],
    });
    return result;
  }

  async acquireWorkspaceInternal(
    state: AgentState,
    workspaceRoot: string,
    mode: LeaseMode,
    signal: AbortSignal,
    record = true,
  ): Promise<WorkspaceLeaseResult> {
    if (state.status !== 'active')
      return workspaceFailure(state.status === 'cancelled' ? 'cancelled' : 'denied');
    const root = canonicalWorkspace(workspaceRoot);
    if (!this.workspaceAllowed(state, root)) {
      if (record) {
        this.recordFailure({
          action: 'workspace.acquire',
          owner: state.registration.owner,
          authorizationRef: state.registration.authorizationRef,
          scopeRev: state.registration.scope.rev,
          code: 'denied',
          workspaceRoot: root,
          mode,
          evidenceRefs: [`deny:workspace-scope:${root}`],
        });
      }
      return workspaceFailure('denied');
    }
    const linked = linkSignals(state.abort.signal, signal);
    const grant = await this.queue.acquire(
      `workspace\u0000${root}`,
      state.registration.owner,
      mode,
      linked.signal,
    );
    linked.dispose();
    if (!grant.ok) {
      if (record) {
        this.recordFailure({
          action: 'workspace.acquire',
          owner: state.registration.owner,
          authorizationRef: state.registration.authorizationRef,
          scopeRev: state.registration.scope.rev,
          code: grant.code,
          workspaceRoot: root,
          mode,
          evidenceRefs: [`workspace:${root}:${grant.code}`],
        });
      }
      return workspaceFailure(grant.code);
    }
    if (state.status !== 'active') {
      this.queue.release(`workspace\u0000${root}`, grant.tokenId);
      return workspaceFailure('cancelled');
    }
    const now = this.clock.now();
    const lease: WorkspaceLease = {
      lockId: randomUUID(),
      workspaceRoot: root,
      owner: state.registration.owner,
      mode,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: grant.expiresAt,
    };
    state.workspaceLocks.set(lease.lockId, { lease, tokenId: grant.tokenId });
    if (record) {
      this.record({
        action: 'workspace.acquire',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        ok: true,
        workspaceRoot: root,
        lockId: lease.lockId,
        mode,
        evidenceRefs: [`workspace-lock:${lease.lockId}`],
      });
    }
    return { ok: true, lease };
  }

  releaseWorkspaceToken(state: AgentState, lockId: string): boolean {
    const lock = state.workspaceLocks.get(lockId);
    if (lock === undefined) return false;
    const key = `workspace\u0000${lock.lease.workspaceRoot}`;
    const released = this.queue.release(key, lock.tokenId);
    state.workspaceLocks.delete(lockId);
    if (released) {
      this.recordSafe({
        action: 'workspace.release',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        ok: true,
        workspaceRoot: lock.lease.workspaceRoot,
        lockId,
        mode: lock.lease.mode,
        evidenceRefs: [`workspace-lock:${lockId}:released`],
      });
    }
    return released;
  }

  async switchInternal(
    state: AgentState,
    leaseId: string,
    targetId: string,
    mode: LeaseMode,
    signal: AbortSignal,
  ): Promise<LeaseResult> {
    if (state.status !== 'active')
      return failure(state.status === 'cancelled' ? 'cancelled' : 'denied');
    const held = state.leases.get(leaseId);
    if (held === undefined) {
      const foreign = this.coordinator.leases.get(leaseId);
      const code: LeaseFailureCode = foreign === undefined ? 'stale' : 'denied';
      this.recordFailure({
        action: 'deny',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code,
        leaseId,
        targetId,
        evidenceRefs: [`switch:${leaseId}:${code}`],
      });
      return failure(code);
    }
    const target = await this.resolveTarget(targetId);
    if (target === undefined) return failure('stale');
    if (!this.windowGrantAllowed(state, target, mode)) {
      this.recordFailure({
        action: 'deny',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'denied',
        leaseId,
        targetId,
        mode,
        evidenceRefs: [`deny:switch:${targetId}:${mode}`],
      });
      return failure('denied');
    }
    if (target.workspaceRoot !== undefined && !this.workspaceAllowed(state, target.workspaceRoot)) {
      this.recordFailure({
        action: 'deny',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'denied',
        leaseId,
        targetId,
        workspaceRoot: target.workspaceRoot,
        evidenceRefs: [`deny:switch-workspace:${targetId}`],
      });
      return failure('denied');
    }
    const inputsReleased = await this.drainInput(state.registration.owner.agentId);
    void inputsReleased;
    if (signal.aborted || state.status !== 'active') return failure('cancelled');
    let newWorkspaceLockId: string | undefined;
    const oldWorkspaceRoot =
      held.target.workspaceRoot === undefined
        ? undefined
        : canonicalWorkspace(held.target.workspaceRoot);
    const newWorkspaceRoot =
      target.workspaceRoot === undefined ? undefined : canonicalWorkspace(target.workspaceRoot);
    const reuseWorkspaceLock =
      oldWorkspaceRoot !== undefined &&
      newWorkspaceRoot !== undefined &&
      oldWorkspaceRoot === newWorkspaceRoot &&
      held.workspaceLockId !== undefined &&
      held.lease.mode === mode;
    if (newWorkspaceRoot !== undefined && !reuseWorkspaceLock) {
      const lock = await this.acquireWorkspaceInternal(
        state,
        newWorkspaceRoot,
        mode,
        signal,
        false,
      );
      if (!lock.ok) {
        this.recordFailure({
          action: 'switch',
          owner: state.registration.owner,
          authorizationRef: state.registration.authorizationRef,
          scopeRev: state.registration.scope.rev,
          code: lock.code,
          leaseId,
          targetId,
          mode,
          workspaceRoot: newWorkspaceRoot,
          evidenceRefs: [`switch:${leaseId}->${targetId}:workspace:${lock.code}`],
        });
        return failure(lock.code);
      }
      newWorkspaceLockId = lock.lease.lockId;
    }
    const linked = linkSignals(state.abort.signal, signal);
    const switched = await this.coordinator.switch(
      state.registration.owner,
      leaseId,
      target.windowKey,
      mode,
      linked.signal,
      { scopeRev: state.registration.scope.rev },
    );
    linked.dispose();
    if (!switched.ok) {
      if (newWorkspaceLockId !== undefined) this.releaseWorkspaceToken(state, newWorkspaceLockId);
      this.recordFailure({
        action: 'switch',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: switched.code,
        leaseId,
        targetId,
        mode,
        evidenceRefs: [`switch:${leaseId}->${targetId}:${switched.code}`],
      });
      return switched;
    }
    await this.releaseForegroundHold(state, leaseId, false);
    const oldWorkspaceLockId = held.workspaceLockId;
    state.leases.delete(leaseId);
    state.leases.set(switched.lease.leaseId, {
      lease: switched.lease,
      target,
      ...(newWorkspaceLockId === undefined ? {} : { workspaceLockId: newWorkspaceLockId }),
    });
    if (oldWorkspaceLockId !== undefined && oldWorkspaceLockId !== newWorkspaceLockId) {
      this.releaseWorkspaceToken(state, oldWorkspaceLockId);
    }
    this.record({
      action: 'switch',
      owner: state.registration.owner,
      authorizationRef: state.registration.authorizationRef,
      scopeRev: state.registration.scope.rev,
      ok: true,
      leaseId: switched.lease.leaseId,
      targetId,
      mode,
      ...(target.workspaceRoot === undefined ? {} : { workspaceRoot: target.workspaceRoot }),
      ...(newWorkspaceLockId === undefined ? {} : { lockId: newWorkspaceLockId }),
      evidenceRefs: [
        `lease:${switched.lease.leaseId}`,
        `window:${target.windowKey.hwndHex}:g${target.windowKey.generation}`,
      ],
    });
    return switched;
  }

  async releaseLeaseInternal(state: AgentState, leaseId: string, reason: string): Promise<boolean> {
    const held = state.leases.get(leaseId);
    if (held === undefined) {
      const foreign = this.coordinator.leases.get(leaseId);
      this.recordFailure({
        action: 'deny',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: foreign === undefined ? 'stale' : 'denied',
        leaseId,
        evidenceRefs: [`release:${leaseId}:${foreign === undefined ? 'stale' : 'denied'}`],
      });
      return false;
    }
    await this.drainInput(state.registration.owner.agentId);
    await this.releaseForegroundHold(state, leaseId, false);
    const released = await this.coordinator.release(state.registration.owner, leaseId);
    if (released) {
      state.leases.delete(leaseId);
      if (held.workspaceLockId !== undefined)
        this.releaseWorkspaceToken(state, held.workspaceLockId);
    }
    this.recordSafe({
      action: 'release',
      owner: state.registration.owner,
      authorizationRef: state.registration.authorizationRef,
      scopeRev: state.registration.scope.rev,
      ok: released,
      ...(released ? {} : { code: 'stale' }),
      leaseId,
      targetId: held.target.targetId,
      mode: held.lease.mode,
      evidenceRefs: [`release:${leaseId}:${released ? 'ok' : 'stale'}`],
      summary: reason,
    });
    return released;
  }

  async acquireForegroundInternal(
    state: AgentState,
    leaseId: string,
    targetId: string | undefined,
    signal: AbortSignal,
  ): Promise<LeaseResult> {
    if (state.status !== 'active')
      return failure(state.status === 'cancelled' ? 'cancelled' : 'denied');
    const held = state.leases.get(leaseId);
    if (held === undefined) return failure('denied');
    if (held.lease.mode !== 'write') return failure('denied');
    if (
      targetId !== undefined &&
      targetId !== held.target.targetId &&
      targetId !== held.target.windowId
    ) {
      return failure('stale');
    }
    const existing = state.foregrounds.get(leaseId);
    if (existing !== undefined) {
      const current = this.coordinator.foregroundHolder(held.lease.windowKey.desktopId);
      if (
        current === undefined ||
        current.leaseId !== leaseId ||
        !sameOwner(current.owner, state.registration.owner)
      ) {
        return failure('stale');
      }
      return { ok: true, lease: held.lease };
    }
    const validated = await this.coordinator.validate(
      state.registration.owner,
      leaseId,
      held.lease.windowKey,
      { scopeRev: state.registration.scope.rev },
    );
    if (!validated.ok) return validated;
    const desktopId = held.lease.windowKey.desktopId;
    const queueKey = `foreground\u0000${desktopId}`;
    const linked = linkSignals(state.abort.signal, signal);
    const grant = await this.queue.acquire(
      queueKey,
      state.registration.owner,
      'write',
      linked.signal,
    );
    if (!grant.ok) {
      linked.dispose();
      return failure(grant.code);
    }
    const deadline = Date.now() + this.waitTimeoutMs;
    try {
      for (;;) {
        if (signal.aborted || state.status !== 'active') return failure('cancelled');
        const attempted = await this.coordinator.acquireForeground(
          state.registration.owner,
          leaseId,
          held.lease.windowKey,
          linked.signal,
        );
        if (attempted.ok) {
          state.foregrounds.set(leaseId, {
            leaseId,
            desktopId,
            windowKey: held.lease.windowKey,
            queueToken: grant.tokenId,
          });
          this.foregroundWriters = this.countForegroundWriters();
          if (this.foregroundWriters > this.maxForegroundWriters) {
            this.maxForegroundWriters = this.foregroundWriters;
          }
          this.recordSafe({
            action: 'foreground.acquire',
            owner: state.registration.owner,
            authorizationRef: state.registration.authorizationRef,
            scopeRev: state.registration.scope.rev,
            ok: true,
            targetId: held.target.targetId,
            leaseId,
            evidenceRefs: [`foreground:${desktopId}:${leaseId}`],
          });
          return attempted;
        }
        if (attempted.code !== 'busy') return attempted;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return failure('busy');
        const waited = await sleep(Math.min(this.pollIntervalMs, remaining), linked.signal);
        if (!waited) return failure('cancelled');
      }
    } finally {
      linked.dispose();
      if (!state.foregrounds.has(leaseId)) {
        this.queue.release(queueKey, grant.tokenId);
      }
    }
  }

  async verifyForegroundInternal(
    state: AgentState,
    leaseId: string,
    targetId: string | undefined,
    signal: AbortSignal,
  ): Promise<LeaseResult> {
    const held = state.leases.get(leaseId);
    const foreground = state.foregrounds.get(leaseId);
    if (held === undefined || foreground === undefined) {
      this.recordFailure({
        action: 'deny',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'denied',
        leaseId,
        evidenceRefs: [`foreground.verify:${leaseId}:no-token`],
      });
      return failure('denied');
    }
    if (
      targetId !== undefined &&
      targetId !== held.target.targetId &&
      targetId !== held.target.windowId
    ) {
      return failure('stale');
    }
    const linked = linkSignals(state.abort.signal, signal);
    const verified = await this.coordinator.verifyForeground(
      state.registration.owner,
      leaseId,
      foreground.windowKey,
      linked.signal,
    );
    linked.dispose();
    if (!verified.ok) {
      await this.drainInput(state.registration.owner.agentId);
      await this.releaseForegroundHold(state, leaseId, true);
      this.recordFailure({
        action: 'foreground.verify',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: verified.code,
        leaseId,
        targetId: held.target.targetId,
        evidenceRefs: [`foreground.verify:${leaseId}:${verified.code}`],
      });
      return verified;
    }
    this.recordSafe({
      action: 'foreground.verify',
      owner: state.registration.owner,
      authorizationRef: state.registration.authorizationRef,
      scopeRev: state.registration.scope.rev,
      ok: true,
      leaseId,
      targetId: held.target.targetId,
      evidenceRefs: [`foreground.verify:${leaseId}:ok`],
    });
    return verified;
  }

  private async releaseForegroundHold(
    state: AgentState,
    leaseId: string,
    record: boolean,
  ): Promise<boolean> {
    const foreground = state.foregrounds.get(leaseId);
    if (foreground === undefined) return false;
    state.foregrounds.delete(leaseId);
    const desktopId = foreground.desktopId;
    await this.coordinator.releaseForeground(state.registration.owner, desktopId).catch(() => 0);
    const queueKey = `foreground\u0000${desktopId}`;
    this.queue.release(queueKey, foreground.queueToken);
    this.foregroundWriters = this.countForegroundWriters();
    if (record) {
      this.recordSafe({
        action: 'foreground.release',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        ok: true,
        leaseId,
        evidenceRefs: [`foreground.release:${desktopId}:${leaseId}`],
      });
    }
    return true;
  }

  private countForegroundWriters(): number {
    let count = 0;
    for (const state of this.agents.values()) count += state.foregrounds.size;
    return count;
  }

  private async checkProcessInternal(
    state: AgentState,
    pid: number,
    signal?: AbortSignal,
  ): Promise<WorkerProcessCheck> {
    if (state.status !== 'active') return { ok: false, code: 'denied' };
    let target: WorkerResourceTarget | undefined;
    for (const grant of state.registration.windows) {
      const candidate = await this.targets.resolve(grant.windowId);
      if (candidate !== undefined && candidate.windowKey.pid === pid) {
        target = candidate;
        break;
      }
    }
    if (target === undefined) {
      this.recordFailure({
        action: 'process.check',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'denied',
        evidenceRefs: [`process:${pid}:denied`],
      });
      return { ok: false, code: 'denied' };
    }
    if (signal?.aborted === true) return { ok: false, code: 'cancelled' };
    if (this.processProbe === undefined) {
      this.recordFailure({
        action: 'process.check',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'stale',
        targetId: target.targetId,
        evidenceRefs: [`process:${pid}:unavailable`],
      });
      return { ok: false, code: 'stale' };
    }
    const probe = await this.processProbe(pid);
    if (probe === null || probe.pid !== pid) {
      this.recordFailure({
        action: 'process.check',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'stale',
        targetId: target.targetId,
        evidenceRefs: [`process:${pid}:missing`],
      });
      return { ok: false, code: 'stale' };
    }
    if (
      probe.processStartedAt !== undefined &&
      probe.processStartedAt !== target.windowKey.processStartedAt
    ) {
      this.recordFailure({
        action: 'process.check',
        owner: state.registration.owner,
        authorizationRef: state.registration.authorizationRef,
        scopeRev: state.registration.scope.rev,
        code: 'stale',
        targetId: target.targetId,
        evidenceRefs: [`process:${pid}:instance-changed`],
      });
      return { ok: false, code: 'stale' };
    }
    this.recordSafe({
      action: 'process.check',
      owner: state.registration.owner,
      authorizationRef: state.registration.authorizationRef,
      scopeRev: state.registration.scope.rev,
      ok: true,
      targetId: target.targetId,
      evidenceRefs: [
        `process:${pid}:${probe.processStartedAt ?? target.windowKey.processStartedAt}`,
      ],
      ...(probe.name === undefined ? {} : { summary: probe.name }),
    });
    return {
      ok: true,
      pid,
      processStartedAt: probe.processStartedAt ?? target.windowKey.processStartedAt,
      ...(probe.name === undefined ? {} : { name: probe.name }),
    };
  }

  private async drainInput(agentId: string): Promise<number> {
    const state = this.agents.get(agentId);
    if (state === undefined) return 0;
    const session = state.inputSession;
    if (session === undefined) return 0;
    const before = session.pressedCount;
    session.cancel();
    for (let guard = 0; guard < 20; guard += 1) {
      const pending = [...state.inFlightInputs];
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
    if (session.pressedCount > 0) {
      try {
        await session.releaseAll();
      } catch {
        // Release failure disables writes in InputSession; cleanup continues.
      }
    }
    return before;
  }

  ownershipRecords(): readonly OwnershipRecord[] {
    return this.records;
  }

  metrics(): ResourceMetrics {
    let activeAgents = 0;
    let activeLeases = 0;
    let workspaceLocks = 0;
    let heldInputs = 0;
    for (const state of this.agents.values()) {
      if (state.status === 'active') activeAgents += 1;
      activeLeases += state.leases.size;
      workspaceLocks += state.workspaceLocks.size;
      heldInputs += state.inputSession?.pressedCount ?? 0;
    }
    return {
      activeAgents,
      activeLeases,
      workspaceLocks,
      heldInputs,
      foregroundWriters: this.countForegroundWriters(),
      maxForegroundWriters: this.maxForegroundWriters,
      queuedForeground: this.queue.totalWaiters('foreground\u0000'),
    };
  }

  /** Current foreground token holder count on one desktop (T11 semantics). */
  foregroundHolderCount(desktopId: string): number {
    const holder = this.coordinator.foregroundHolder(desktopId);
    return holder === undefined ? 0 : 1;
  }

  private record(
    input: Omit<OwnershipRecord, 'schemaVersion' | 'seq' | 'at' | 'agentId' | 'evidenceRefs'> & {
      readonly evidenceRefs: readonly string[];
    },
  ): OwnershipRecord {
    const seq = this.seq + 1;
    this.seq = seq;
    const evidenceRefs = [
      `ownership:${seq}`,
      ...input.evidenceRefs.filter((ref) => ref.length > 0),
    ];
    const parsed = ownershipRecordSchema.parse({
      ...input,
      schemaVersion: 1,
      seq,
      at: new Date(this.clock.now()).toISOString(),
      agentId: input.owner.agentId,
      evidenceRefs,
    });
    this.records.push(parsed);
    this.appendRecord(parsed);
    return parsed;
  }

  private recordSafe(
    input: Omit<OwnershipRecord, 'schemaVersion' | 'seq' | 'at' | 'agentId' | 'evidenceRefs'> & {
      readonly evidenceRefs: readonly string[];
    },
  ): OwnershipRecord | undefined {
    try {
      return this.record(input);
    } catch {
      return undefined;
    }
  }

  private recordFailure(
    input: Omit<
      OwnershipRecord,
      'schemaVersion' | 'seq' | 'at' | 'agentId' | 'ok' | 'evidenceRefs'
    > & {
      readonly evidenceRefs: readonly string[];
    },
  ): void {
    this.recordSafe({ ...input, ok: false });
  }

  private appendRecord(record: OwnershipRecord): void {
    if (this.ownershipLogPath === undefined) return;
    if (!this.logPrepared) {
      mkdirSync(dirname(this.ownershipLogPath), { recursive: true });
      this.logPrepared = true;
    }
    appendFileSync(this.ownershipLogPath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async close(): Promise<void> {
    await this.cancelAll('manager_closed');
    this.queue.close();
    this.closed = true;
    if (activeManager === this) activeManager = undefined;
  }
}

/**
 * Host-issued channel handle. The owner, scope and grant are closed over by
 * the manager; callers cannot pass a different owner/agent id to borrow a
 * parent's or sibling's identity.
 */
export class WorkerResourceChannel {
  private readonly manager: WorkerResourceManager;
  private readonly state: AgentState;

  constructor(manager: WorkerResourceManager, state: AgentState) {
    this.manager = manager;
    this.state = state;
  }

  get agentId(): string {
    return this.state.registration.owner.agentId;
  }

  get owner(): Owner {
    return { ...this.state.registration.owner };
  }

  get authorizationRef(): string {
    return this.state.registration.authorizationRef;
  }

  get active(): boolean {
    return this.state.status === 'active';
  }

  acquire(targetId: string, mode: LeaseMode, signal?: AbortSignal): Promise<LeaseResult> {
    return this.runAcquire(targetId, mode, signal ?? new AbortController().signal);
  }

  async acquireMany(
    requests: readonly WorkerResourceRequest[],
    signal?: AbortSignal,
  ): Promise<WorkerResourceBatchResult> {
    const callSignal = signal ?? new AbortController().signal;
    if (this.state.status !== 'active') {
      return { ok: false, code: this.state.status === 'cancelled' ? 'cancelled' : 'denied' };
    }
    type Op =
      | {
          readonly kind: 'window';
          readonly request: Extract<WorkerResourceRequest, { targetId: string }>;
          readonly target: WorkerResourceTarget;
          readonly sortKey: string;
        }
      | {
          readonly kind: 'workspace';
          readonly root: string;
          readonly mode: LeaseMode;
          readonly sortKey: string;
        };
    const ops: Op[] = [];
    for (const request of requests) {
      if (request.kind === 'workspace') {
        const root = canonicalWorkspace(request.workspaceRoot);
        if (!this.manager['workspaceAllowed'](this.state, root)) {
          return { ok: false, code: 'denied' };
        }
        ops.push({
          kind: 'workspace',
          root,
          mode: request.mode,
          sortKey: `0\u0000workspace\u0000${root}\u0000${request.mode}`,
        });
        continue;
      }
      const target = await this.manager['resolveTarget'](request.targetId);
      if (target === undefined) {
        this.manager['recordFailure']({
          action: 'acquire_many',
          owner: this.state.registration.owner,
          authorizationRef: this.state.registration.authorizationRef,
          scopeRev: this.state.registration.scope.rev,
          code: 'stale',
          targetId: request.targetId,
          evidenceRefs: [`acquire_many:${request.targetId}:stale`],
        });
        return { ok: false, code: 'stale' };
      }
      if (!this.manager['windowGrantAllowed'](this.state, target, request.mode)) {
        this.manager['recordFailure']({
          action: 'acquire_many',
          owner: this.state.registration.owner,
          authorizationRef: this.state.registration.authorizationRef,
          scopeRev: this.state.registration.scope.rev,
          code: 'denied',
          targetId: request.targetId,
          mode: request.mode,
          evidenceRefs: [`acquire_many:${request.targetId}:denied`],
        });
        return { ok: false, code: 'denied' };
      }
      if (target.workspaceRoot !== undefined) {
        if (!this.manager['workspaceAllowed'](this.state, target.workspaceRoot)) {
          return { ok: false, code: 'denied' };
        }
        const root = canonicalWorkspace(target.workspaceRoot);
        ops.push({
          kind: 'workspace',
          root,
          mode: request.mode,
          sortKey: `0\u0000workspace\u0000${root}\u0000${request.mode}`,
        });
      }
      ops.push({
        kind: 'window',
        request,
        target,
        sortKey: `1\u0000${stableWindowSortKey(target.windowKey)}\u0000${request.mode}`,
      });
    }
    const seen = new Set<string>();
    const sorted = ops
      .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))
      .filter((op) => {
        const key =
          op.kind === 'workspace'
            ? `w:${op.root}:${op.mode}`
            : `l:${op.target.targetId}:${op.request.mode}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    const acquiredLeases: WindowLease[] = [];
    const acquiredLocks: WorkspaceLease[] = [];
    const rollback = async (): Promise<void> => {
      for (const lease of [...acquiredLeases].reverse()) {
        const held = this.state.leases.get(lease.leaseId);
        await this.manager['coordinator']
          .release(this.state.registration.owner, lease.leaseId)
          .catch(() => false);
        this.state.leases.delete(lease.leaseId);
        if (held?.workspaceLockId !== undefined) {
          this.manager['releaseWorkspaceToken'](this.state, held.workspaceLockId);
        }
      }
      for (const lock of [...acquiredLocks].reverse()) {
        this.manager['releaseWorkspaceToken'](this.state, lock.lockId);
      }
    };
    for (const op of sorted) {
      if (this.state.status !== 'active') {
        await rollback();
        return { ok: false, code: 'cancelled' };
      }
      if (op.kind === 'workspace') {
        const lock = await this.manager['acquireWorkspaceInternal'](
          this.state,
          op.root,
          op.mode,
          callSignal,
          true,
        );
        if (!lock.ok) {
          await rollback();
          return { ok: false, code: lock.code };
        }
        acquiredLocks.push(lock.lease);
        continue;
      }
      const result = await this.manager['acquireWindowInternal'](
        this.state,
        op.target,
        op.request.mode,
        callSignal,
        { acquireWorkspace: false },
      );
      if (!result.ok) {
        await rollback();
        return { ok: false, code: result.code };
      }
      acquiredLeases.push(result.lease);
    }
    // Attach explicit workspace locks to acquired window leases by workspace.
    for (const lease of acquiredLeases) {
      const held = this.state.leases.get(lease.leaseId);
      if (held?.target.workspaceRoot === undefined || held.workspaceLockId !== undefined) continue;
      const root = canonicalWorkspace(held.target.workspaceRoot);
      const lock = acquiredLocks.find(
        (candidate) =>
          candidate.workspaceRoot === root &&
          (candidate.mode === lease.mode || lease.mode === 'read'),
      );
      if (lock !== undefined) {
        this.state.leases.set(lease.leaseId, { ...held, workspaceLockId: lock.lockId });
      }
    }
    this.manager['recordSafe']({
      action: 'acquire_many',
      owner: this.state.registration.owner,
      authorizationRef: this.state.registration.authorizationRef,
      scopeRev: this.state.registration.scope.rev,
      ok: true,
      evidenceRefs: [
        ...acquiredLeases.map((lease) => `lease:${lease.leaseId}`),
        ...acquiredLocks.map((lock) => `workspace-lock:${lock.lockId}`),
      ],
    });
    return { ok: true, leases: acquiredLeases, workspaceLocks: acquiredLocks };
  }

  private async runAcquire(
    targetId: string,
    mode: LeaseMode,
    signal: AbortSignal,
  ): Promise<LeaseResult> {
    if (this.state.status !== 'active') {
      return { ok: false, code: this.state.status === 'cancelled' ? 'cancelled' : 'denied' };
    }
    if (signal.aborted) return { ok: false, code: 'cancelled' };
    const target = await this.manager['resolveTarget'](targetId);
    if (target === undefined) {
      this.manager['recordFailure']({
        action: 'acquire',
        owner: this.state.registration.owner,
        authorizationRef: this.state.registration.authorizationRef,
        scopeRev: this.state.registration.scope.rev,
        code: 'stale',
        targetId,
        mode,
        evidenceRefs: [`acquire:${targetId}:stale`],
      });
      return { ok: false, code: 'stale' };
    }
    return this.manager['acquireWindowInternal'](this.state, target, mode, signal);
  }

  switch(
    leaseId: string,
    targetId: string,
    mode: LeaseMode,
    signal?: AbortSignal,
  ): Promise<LeaseResult> {
    const linked = linkSignals(this.state.abort.signal, signal);
    return this.manager
      .switchInternal(this.state, leaseId, targetId, mode, linked.signal)
      .finally(() => linked.dispose());
  }

  release(leaseId: string): Promise<boolean> {
    return this.manager.releaseLeaseInternal(this.state, leaseId, 'released');
  }

  async releaseOwner(): Promise<number> {
    return this.manager.cleanupAgent(this.agentId, 'terminal', 'channel_released');
  }

  async releaseConflicting(requests: readonly WorkerResourceRequest[]): Promise<number> {
    return this.manager.releaseConflictingWrites(this.agentId, requests);
  }

  acquireWorkspace(
    workspaceRoot: string,
    mode: LeaseMode,
    signal?: AbortSignal,
  ): Promise<WorkspaceLeaseResult> {
    return this.manager.acquireWorkspaceInternal(
      this.state,
      workspaceRoot,
      mode,
      signal ?? this.state.abort.signal,
      true,
    );
  }

  releaseWorkspace(lockId: string): boolean {
    return this.manager.releaseWorkspaceToken(this.state, lockId);
  }

  acquireForeground(
    leaseId: string,
    targetId?: string,
    signal?: AbortSignal,
  ): Promise<LeaseResult> {
    const linked = linkSignals(this.state.abort.signal, signal);
    return this.manager
      .acquireForegroundInternal(this.state, leaseId, targetId, linked.signal)
      .finally(() => linked.dispose());
  }

  verifyForeground(leaseId: string, targetId?: string, signal?: AbortSignal): Promise<LeaseResult> {
    const linked = linkSignals(this.state.abort.signal, signal);
    return this.manager
      .verifyForegroundInternal(this.state, leaseId, targetId, linked.signal)
      .finally(() => linked.dispose());
  }

  releaseForeground(leaseId?: string): Promise<number> {
    return this.manager.releaseForeground(this.agentId, leaseId);
  }

  performInput(leaseId: string, action: InputAction, signal?: AbortSignal): Promise<InputReceipt> {
    return this.manager.performInput(this.agentId, leaseId, action, signal);
  }

  attachInputSession(session: WorkerInputSessionLike): void {
    this.manager.attachInputSession(this.agentId, session);
  }

  checkProcess(pid: number, signal?: AbortSignal): Promise<WorkerProcessCheck> {
    return this.manager['checkProcessInternal'](this.state, pid, signal);
  }

  heldInputs(): number {
    return this.state.inputSession?.pressedCount ?? 0;
  }
}

export function createWorkerResourcePoolHooks(
  manager: WorkerResourceManager,
): WorkerPoolResourceHooks {
  return manager.poolHooks();
}

let activeManager: WorkerResourceManager | undefined;

/** Set the manager used by the spec'd module-level `acquireWorkerLease`. */
export function setActiveWorkerResourceManager(manager: WorkerResourceManager | undefined): void {
  activeManager = manager;
}

/**
 * Spec'd entry point: `acquireWorkerLease(owner, targetId, mode, signal)`.
 * The owner must already be an authenticated worker channel on the active
 * manager; a child cannot self-report a parent owner or grant.
 */
export function acquireWorkerLease(
  owner: Owner,
  targetId: string,
  mode: LeaseMode,
  signal: AbortSignal,
): Promise<LeaseResult> {
  if (activeManager === undefined) return Promise.resolve({ ok: false, code: 'denied' });
  return activeManager.acquireWorkerLease(owner, targetId, mode, signal);
}
