import type { LeaseMode, Owner } from '../contracts/execution.js';
import type {
  LeaseFailureCode,
  LeaseResult,
  WindowKey,
  WindowLease,
} from '../contracts/run-context.js';
import {
  type ForegroundHolder,
  isAbortedSignal,
  type LeaseAcquireOptions,
  type LeaseSwitchOptions,
  type LeaseValidateOptions,
  sharedWindowLeaseManager,
  WindowLeaseManager,
  type WindowLeaseManagerOptions,
} from '../core/window-lease.js';

/**
 * Desktop coordinator (0.2.0, T11): the single arbitration point injected
 * into every RunContext. It composes the cross-process SQLite lease table
 * with input draining, foreground exclusivity and focus re-checks.
 *
 * Contract:
 * - `acquire -> validate -> use -> release`; leases are never recovery authority.
 * - `switch` drains old input first, then swaps old lease/device atomically in
 *   the transaction; a failed switch leaves the old lease valid and usable.
 * - One foreground executor per desktop, persisted in the same SQLite database.
 *   Focus is re-checked before granting and immediately before dispatch; if the
 *   user switched away the coordinator stops and releases the token. It never
 *   calls focus recovery to steal the foreground back.
 * - Multiple resources are acquired in stable key order to avoid deadlock and
 *   rolled back together when any acquisition fails.
 */

/** Read-only foreground query port; implementations must not alter focus. */
export interface ForegroundPort {
  /** Current foreground HWND hex, or null when unknown/unsupported. */
  currentForeground(): Promise<string | null>;
}

export type InputDrainReason = 'switch' | 'release' | 'release_owner';

export type InputDrainArgs = {
  readonly owner: Owner;
  readonly lease: WindowLease;
  readonly reason: InputDrainReason;
  readonly signal?: AbortSignal;
};

/** Releases any in-flight keys/mouse for the old window before a swap. */
export interface InputDrainPort {
  drain(args: InputDrainArgs): Promise<void>;
}

export type DesktopCoordinatorOptions = WindowLeaseManagerOptions & {
  /** Inject an existing lease manager instead of creating/using the shared one. */
  readonly leases?: WindowLeaseManager;
  readonly foreground?: ForegroundPort;
  readonly inputDrain?: InputDrainPort;
};

export type AcquireManyRequest = {
  readonly key: WindowKey;
  readonly mode: LeaseMode;
};

export type AcquireManyResult =
  | { readonly ok: true; readonly leases: WindowLease[] }
  | { readonly ok: false; readonly code: LeaseFailureCode };

export type ForegroundActionResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: LeaseFailureCode };

function sameOwner(a: Owner, b: Owner): boolean {
  return a.runId === b.runId && a.agentId === b.agentId;
}

function sameWindow(a: WindowKey, b: WindowKey): boolean {
  return (
    a.desktopId === b.desktopId &&
    a.pid === b.pid &&
    a.processStartedAt === b.processStartedAt &&
    a.hwndHex.toLowerCase() === b.hwndHex.toLowerCase() &&
    a.generation === b.generation &&
    a.accountScope === b.accountScope
  );
}

/** Stable ordering key for multi-resource acquisition. */
export function stableWindowSortKey(key: WindowKey): string {
  return [
    key.desktopId,
    key.hwndHex.toLowerCase(),
    String(key.pid).padStart(12, '0'),
    String(key.generation).padStart(12, '0'),
    key.accountScope,
  ].join('\u0000');
}

export class DesktopCoordinator {
  readonly leases: WindowLeaseManager;
  private readonly ownsLeases: boolean;
  private readonly foreground: ForegroundPort | undefined;
  private readonly inputDrain: InputDrainPort | undefined;

  constructor(options: DesktopCoordinatorOptions = {}) {
    const customManager =
      options.dbPath !== undefined ||
      options.clock !== undefined ||
      options.ttlMs !== undefined ||
      options.renewIntervalMs !== undefined ||
      options.waitTimeoutMs !== undefined ||
      options.pollIntervalMs !== undefined ||
      options.isProcessAlive !== undefined ||
      options.autoRenew !== undefined;
    if (options.leases !== undefined) {
      this.leases = options.leases;
      this.ownsLeases = false;
    } else if (customManager) {
      this.leases = new WindowLeaseManager(options);
      this.ownsLeases = true;
    } else {
      this.leases = sharedWindowLeaseManager();
      this.ownsLeases = false;
    }
    this.foreground = options.foreground;
    this.inputDrain = options.inputDrain;
  }

  /* ------------------------------------------------------------- leases */

  acquire(
    owner: Owner,
    key: WindowKey,
    mode: LeaseMode,
    signal?: AbortSignal,
    options: LeaseAcquireOptions = {},
  ): Promise<LeaseResult> {
    return this.leases.acquire(owner, key, mode, signal, options);
  }

  /**
   * Drain old input, then atomically swap the old lease for a new target.
   * On drain failure, conflict, cancellation or timeout the old lease remains
   * valid and the old device is not replaced.
   */
  async switch(
    owner: Owner,
    leaseId: string,
    key: WindowKey,
    mode: LeaseMode,
    signal?: AbortSignal,
    options: LeaseSwitchOptions = {},
  ): Promise<LeaseResult> {
    if (isAbortedSignal(signal)) return { ok: false, code: 'cancelled' };
    const previous = this.leases.get(leaseId);
    if (previous === undefined) return { ok: false, code: 'stale' };
    if (!sameOwner(previous.owner, owner)) return { ok: false, code: 'denied' };
    const drained = await this.drainInput({
      owner,
      lease: previous,
      reason: 'switch',
      ...(signal === undefined ? {} : { signal }),
    });
    if (!drained) {
      return { ok: false, code: isAbortedSignal(signal) ? 'cancelled' : 'busy' };
    }
    if (isAbortedSignal(signal)) return { ok: false, code: 'cancelled' };
    return this.leases.switch(owner, leaseId, key, mode, signal, options);
  }

  async release(owner: Owner, leaseId: string): Promise<boolean> {
    const previous = this.leases.get(leaseId);
    if (previous !== undefined && sameOwner(previous.owner, owner)) {
      try {
        await this.drainInput({ owner, lease: previous, reason: 'release' });
      } catch {
        // Release must never be blocked by a drain failure.
      }
    }
    return this.leases.release(owner, leaseId);
  }

  async releaseOwner(owner: Owner | string): Promise<number> {
    const owned = this.leases
      .list()
      .filter((lease) =>
        typeof owner === 'string' ? lease.owner.runId === owner : sameOwner(lease.owner, owner),
      );
    for (const lease of owned) {
      try {
        await this.drainInput({ owner: lease.owner, lease, reason: 'release_owner' });
      } catch {
        // Best effort before releasing every lease below.
      }
    }
    return this.leases.releaseOwner(owner);
  }

  releaseRun(runId: string): Promise<number> {
    return this.releaseOwner(runId);
  }

  renew(
    owner: Owner,
    leaseId: string,
    signal?: AbortSignal,
    options: LeaseValidateOptions = {},
  ): Promise<LeaseResult> {
    return this.leases.renew(owner, leaseId, signal, options);
  }

  validate(
    owner: Owner,
    leaseId: string,
    key?: WindowKey,
    options: LeaseValidateOptions = {},
  ): Promise<LeaseResult> {
    return this.leases.validate(owner, leaseId, key, options);
  }

  /**
   * Acquire several resources in stable key order. Any failure releases the
   * resources already acquired by this call (all-or-nothing).
   */
  async acquireMany(
    owner: Owner,
    requests: readonly AcquireManyRequest[],
    signal?: AbortSignal,
    options: LeaseAcquireOptions = {},
  ): Promise<AcquireManyResult> {
    const sorted = [...requests].sort((a, b) => {
      const left = stableWindowSortKey(a.key);
      const right = stableWindowSortKey(b.key);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const acquired: WindowLease[] = [];
    for (const request of sorted) {
      const result = await this.acquire(owner, request.key, request.mode, signal, options);
      if (!result.ok) {
        for (const lease of acquired.reverse()) {
          await this.leases.release(owner, lease.leaseId).catch(() => false);
        }
        return { ok: false, code: result.code };
      }
      acquired.push(result.lease);
    }
    return { ok: true, leases: acquired };
  }

  list(): readonly WindowLease[] {
    return this.leases.list();
  }

  holderOf(window: WindowKey | string, mode: LeaseMode = 'write'): WindowLease | undefined {
    return this.leases.holderOf(window, mode);
  }

  sweep(): void {
    this.leases.sweep();
  }

  /* --------------------------------------------------------- foreground */

  /**
   * Grant the single desktop foreground token to the write lease owner only
   * after re-checking that the target is actually foreground. Never steals
   * focus: a mismatch (user switched away) returns `stale`.
   */
  async acquireForeground(
    owner: Owner,
    leaseId: string,
    key: WindowKey,
    signal?: AbortSignal,
  ): Promise<LeaseResult> {
    if (isAbortedSignal(signal)) return { ok: false, code: 'cancelled' };
    const lease = this.leases.get(leaseId);
    if (lease === undefined) return { ok: false, code: 'stale' };
    if (!sameOwner(lease.owner, owner)) return { ok: false, code: 'denied' };
    if (!sameWindow(lease.windowKey, key)) return { ok: false, code: 'stale' };
    if (lease.mode !== 'write') return { ok: false, code: 'denied' };
    if (!(await this.foregroundMatches(key))) return { ok: false, code: 'stale' };
    return this.leases.claimForegroundSync(owner, leaseId, key);
  }

  /**
   * Re-check focus immediately before dispatch. If the user switched away,
   * drop the token and stop (`stale`); focus is never pulled back.
   */
  async verifyForeground(
    owner: Owner,
    leaseId: string,
    key: WindowKey,
    signal?: AbortSignal,
  ): Promise<LeaseResult> {
    if (isAbortedSignal(signal)) return { ok: false, code: 'cancelled' };
    const holder = this.leases.foregroundHolder(key.desktopId);
    if (holder === undefined) return { ok: false, code: 'stale' };
    if (!sameOwner(holder.owner, owner)) return { ok: false, code: 'denied' };
    if (holder.leaseId !== leaseId || holder.hwndHex.toLowerCase() !== key.hwndHex.toLowerCase()) {
      return { ok: false, code: 'stale' };
    }
    if (!(await this.foregroundMatches(key))) {
      this.leases.releaseForegroundSync(owner, key.desktopId);
      return { ok: false, code: 'stale' };
    }
    return this.leases.verifyForegroundSync(owner, leaseId, key);
  }

  /** Alias emphasizing the pre-dispatch focus re-check. */
  assertForegroundBeforeDispatch(
    owner: Owner,
    leaseId: string,
    key: WindowKey,
    signal?: AbortSignal,
  ): Promise<LeaseResult> {
    return this.verifyForeground(owner, leaseId, key, signal);
  }

  /** Grant -> pre-dispatch re-check -> action -> release. */
  async withForeground<T>(
    args: { owner: Owner; leaseId: string; windowKey: WindowKey; signal?: AbortSignal },
    action: () => Promise<T>,
  ): Promise<ForegroundActionResult<T>> {
    const granted = await this.acquireForeground(
      args.owner,
      args.leaseId,
      args.windowKey,
      args.signal,
    );
    if (!granted.ok) return granted;
    try {
      const verified = await this.verifyForeground(
        args.owner,
        args.leaseId,
        args.windowKey,
        args.signal,
      );
      if (!verified.ok) return verified;
      const value = await action();
      return { ok: true, value };
    } finally {
      this.leases.releaseForegroundSync(args.owner, args.windowKey.desktopId);
    }
  }

  foregroundHolder(desktopId: string): ForegroundHolder | undefined {
    return this.leases.foregroundHolder(desktopId);
  }

  async releaseForeground(owner: Owner | string, desktopId?: string): Promise<number> {
    return this.leases.releaseForegroundSync(owner, desktopId);
  }

  async close(): Promise<void> {
    if (this.ownsLeases) this.leases.close();
  }

  /* ---------------------------------------------------------- internals */

  private async foregroundMatches(key: WindowKey): Promise<boolean> {
    if (this.foreground === undefined) return true;
    try {
      const current = await this.foreground.currentForeground();
      if (current === null || current === undefined) return false;
      return current.toLowerCase() === key.hwndHex.toLowerCase();
    } catch {
      // Fail closed: unknown foreground cannot be authorized to dispatch.
      return false;
    }
  }

  private async drainInput(args: InputDrainArgs): Promise<boolean> {
    if (this.inputDrain === undefined) return true;
    if (isAbortedSignal(args.signal)) return false;
    try {
      await this.inputDrain.drain(args);
      return !isAbortedSignal(args.signal);
    } catch {
      return false;
    }
  }
}
