import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LeaseMode, Owner } from '../contracts/execution.js';
import type {
  LeaseFailureCode,
  LeaseResult,
  WindowKey,
  WindowLease,
} from '../contracts/run-context.js';

export type { LeaseResult } from '../contracts/run-context.js';

/**
 * Cross-run desktop resource leases (0.2.0, T11).
 *
 * - Shared by every GUI/CLI host through one user-scoped local SQLite table
 *   (`node:sqlite`), never a per-RunContext Map and never split by workspace.
 * - Reads share a window; a write is exclusive against every other owner.
 * - `WindowKey.generation` is compared inside the transaction: a lease issued
 *   for an older window generation can never dispatch on a recreated window.
 * - Lease ids are server-generated and unpredictable; a foreign id can never
 *   overwrite or release another owner's lease.
 * - 30 s TTL, 10 s renewal; expired, dead-process, revoked or clock-anomalous
 *   leases are swept before every decision. Contention is FCFS, waits up to
 *   5 s and is cancellable; timeout returns `busy`.
 * - Foreground arbitration has one executor per desktop and is also persisted
 *   so two hosts cannot both claim the foreground.
 */

export const LEASE_TTL_MS = 30_000;
export const LEASE_RENEW_INTERVAL_MS = 10_000;
export const LEASE_WAIT_TIMEOUT_MS = 5_000;
export const LEASE_POLL_INTERVAL_MS = 25;
export const LEASE_DB_FILE = 'leases.sqlite';

export type WindowLeaseManagerOptions = {
  /** `:memory:` or a file path. Defaults to the user-scoped local lease DB. */
  readonly dbPath?: string;
  /** Millisecond clock used for lease TTL, expiry and anomaly detection. */
  readonly clock?: () => number;
  readonly ttlMs?: number;
  readonly renewIntervalMs?: number;
  readonly waitTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly isProcessAlive?: (pid: number, processStartedAt: string) => boolean;
  readonly autoRenew?: boolean;
};

export type LeaseAcquireOptions = {
  readonly scopeRev?: number;
  readonly waitMs?: number;
};

export type LeaseSwitchOptions = LeaseAcquireOptions;

export type LeaseValidateOptions = {
  readonly scopeRev?: number;
};

export type ForegroundHolder = {
  readonly desktopId: string;
  readonly owner: Owner;
  readonly leaseId: string;
  readonly hwndHex: string;
};

type Clock = () => number;

type LeaseRow = {
  lease_id: string;
  run_id: string;
  agent_id: string;
  desktop_id: string;
  pid: number;
  process_started_at: string;
  hwnd_hex: string;
  generation: number;
  account_scope: string;
  resource_key: string;
  mode: string;
  scope_rev: number;
  acquired_at: string;
  expires_at: string;
  acquired_ms: number;
  expires_ms: number;
};

type ForegroundRow = {
  desktop_id: string;
  run_id: string;
  agent_id: string;
  lease_id: string;
  hwnd_hex: string;
  acquired_ms: number;
  expires_ms: number;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS lease_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS window_leases (
  lease_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  desktop_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  process_started_at TEXT NOT NULL,
  hwnd_hex TEXT NOT NULL,
  generation INTEGER NOT NULL,
  account_scope TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('read', 'write')),
  scope_rev INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  acquired_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS window_leases_resource_idx ON window_leases(resource_key);

CREATE TABLE IF NOT EXISTS lease_waiters (
  ticket INTEGER PRIMARY KEY AUTOINCREMENT,
  waiter_id TEXT NOT NULL UNIQUE,
  resource_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS lease_waiters_resource_idx ON lease_waiters(resource_key, ticket);

CREATE TABLE IF NOT EXISTS desktop_foreground (
  desktop_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  hwnd_hex TEXT NOT NULL,
  acquired_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL
) STRICT;
`;

/** User-scoped fixed database path shared by GUI and CLI hosts. */
export function defaultLeaseDatabasePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.CAPYAGENT_LEASE_DB;
  if (override !== undefined && override.trim() !== '') return override;
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA ?? env.APPDATA ?? path.win32.join(homedir(), 'AppData', 'Local');
    return path.win32.join(base, 'CapyAgent', LEASE_DB_FILE);
  }
  if (platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', 'CapyAgent', LEASE_DB_FILE);
  }
  const stateHome = env.XDG_STATE_HOME ?? path.join(homedir(), '.local', 'state');
  return path.join(stateHome, 'capyagent', LEASE_DB_FILE);
}

/** Read the mutable abort state through one call so TS does not narrow it. */
export function isAbortedSignal(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but belongs to another user.
    return code === 'EPERM';
  }
}

function nowIso(ms: number): string {
  return new Date(ms).toISOString();
}

function resourceKeyOf(key: WindowKey): string {
  return `${key.desktopId}\u0000${key.hwndHex.toLowerCase()}`;
}

function sameKey(a: WindowKey, b: WindowKey): boolean {
  return (
    a.desktopId === b.desktopId &&
    a.pid === b.pid &&
    a.processStartedAt === b.processStartedAt &&
    a.hwndHex.toLowerCase() === b.hwndHex.toLowerCase() &&
    a.generation === b.generation &&
    a.accountScope === b.accountScope
  );
}

function keyOfRow(row: LeaseRow): WindowKey {
  return {
    desktopId: row.desktop_id,
    pid: row.pid,
    processStartedAt: row.process_started_at,
    hwndHex: row.hwnd_hex,
    generation: row.generation,
    accountScope: row.account_scope,
  };
}

function leaseOfRow(row: LeaseRow): WindowLease {
  return {
    leaseId: row.lease_id,
    owner: { runId: row.run_id, agentId: row.agent_id },
    windowKey: keyOfRow(row),
    mode: row.mode as LeaseMode,
    scopeRev: row.scope_rev,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
  };
}

function ownerMatches(row: { run_id: string; agent_id: string }, owner: Owner): boolean {
  return row.run_id === owner.runId && row.agent_id === owner.agentId;
}

function failure(code: LeaseFailureCode): LeaseResult {
  return { ok: false, code };
}

export class WindowLeaseManager {
  private readonly dbPath: string;
  private readonly clock: Clock;
  private readonly ttlMs: number;
  private readonly renewIntervalMs: number;
  private readonly waitTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly isProcessAlive: (pid: number, processStartedAt: string) => boolean;
  private readonly autoRenew: boolean;
  private db: DatabaseSync | undefined;
  private renewTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private readonly localLeases = new Map<string, Owner>();

  constructor(options: WindowLeaseManagerOptions = {}) {
    this.dbPath = options.dbPath ?? defaultLeaseDatabasePath();
    this.clock = options.clock ?? Date.now;
    this.ttlMs = options.ttlMs ?? LEASE_TTL_MS;
    this.renewIntervalMs = options.renewIntervalMs ?? LEASE_RENEW_INTERVAL_MS;
    this.waitTimeoutMs = options.waitTimeoutMs ?? LEASE_WAIT_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? LEASE_POLL_INTERVAL_MS;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.autoRenew = options.autoRenew ?? true;
  }

  /* ------------------------------------------------------------ public API */

  /** Async FCFS acquire (waits up to 5 s, cancellable via signal). */
  async acquire(
    owner: Owner,
    key: WindowKey,
    mode: LeaseMode,
    signal?: AbortSignal,
    options: LeaseAcquireOptions = {},
  ): Promise<LeaseResult> {
    if (isAbortedSignal(signal)) return failure('cancelled');
    const scopeRev = options.scopeRev ?? 0;
    const waiterId = this.enqueueWaiter(owner, resourceKeyOf(key));
    const deadline = Date.now() + (options.waitMs ?? this.waitTimeoutMs);
    try {
      for (;;) {
        if (isAbortedSignal(signal)) return failure('cancelled');
        const result = this.transaction(() => {
          const now = this.sweepInTx();
          if (!Number.isFinite(now)) return failure('stale');
          return this.attemptAcquireInTx(owner, key, mode, scopeRev, now, waiterId);
        });
        if (result.ok) return result;
        if (result.code !== 'busy') return result;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return failure('busy');
        const waited = await this.sleep(Math.min(this.pollIntervalMs, remaining), signal);
        if (!waited) return failure('cancelled');
      }
    } finally {
      this.removeWaiter(waiterId);
    }
  }

  /** Async switch: waits FCFS for the target; old lease stays valid on failure. */
  async switch(
    owner: Owner,
    leaseId: string,
    key: WindowKey,
    mode: LeaseMode,
    signal?: AbortSignal,
    options: LeaseSwitchOptions = {},
  ): Promise<LeaseResult> {
    if (isAbortedSignal(signal)) return failure('cancelled');
    const scopeRev = options.scopeRev ?? 0;
    const waiterId = this.enqueueWaiter(owner, resourceKeyOf(key));
    const deadline = Date.now() + (options.waitMs ?? this.waitTimeoutMs);
    try {
      for (;;) {
        if (isAbortedSignal(signal)) return failure('cancelled');
        const result = this.transaction(() => {
          const now = this.sweepInTx();
          if (!Number.isFinite(now)) return failure('stale');
          return this.attemptSwitchInTx(owner, leaseId, key, mode, scopeRev, now, waiterId);
        });
        if (result.ok) return result;
        if (result.code !== 'busy') return result;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return failure('busy');
        const waited = await this.sleep(Math.min(this.pollIntervalMs, remaining), signal);
        if (!waited) return failure('cancelled');
      }
    } finally {
      this.removeWaiter(waiterId);
    }
  }

  async release(owner: Owner, leaseId: string): Promise<boolean> {
    return this.releaseSync(owner, leaseId);
  }

  async releaseOwner(owner: Owner | string): Promise<number> {
    return this.releaseOwnerSync(owner);
  }

  async renew(
    owner: Owner,
    leaseId: string,
    signal?: AbortSignal,
    options: LeaseValidateOptions = {},
  ): Promise<LeaseResult> {
    if (isAbortedSignal(signal)) return failure('cancelled');
    return this.renewSync(owner, leaseId, options);
  }

  async validate(
    owner: Owner,
    leaseId: string,
    key?: WindowKey,
    options: LeaseValidateOptions = {},
  ): Promise<LeaseResult> {
    return this.validateSync(owner, leaseId, key, options);
  }

  /* ------------------------------------------------------ synchronous paths */

  /**
   * Synchronous single attempt used by the existing loop via RunContext; no
   * queue wait, returns `busy` immediately instead of holding a step.
   */
  acquireSync(
    owner: Owner,
    key: WindowKey,
    mode: LeaseMode,
    options: LeaseAcquireOptions & { signal?: AbortSignal } = {},
  ): LeaseResult {
    if (isAbortedSignal(options.signal)) return failure('cancelled');
    return this.transaction(() => {
      const now = this.sweepInTx();
      if (!Number.isFinite(now)) return failure('stale');
      return this.attemptAcquireInTx(owner, key, mode, options.scopeRev ?? 0, now, undefined);
    });
  }

  switchSync(
    owner: Owner,
    leaseId: string,
    key: WindowKey,
    mode: LeaseMode,
    options: LeaseSwitchOptions & { signal?: AbortSignal } = {},
  ): LeaseResult {
    if (isAbortedSignal(options.signal)) return failure('cancelled');
    return this.transaction(() => {
      const now = this.sweepInTx();
      if (!Number.isFinite(now)) return failure('stale');
      return this.attemptSwitchInTx(
        owner,
        leaseId,
        key,
        mode,
        options.scopeRev ?? 0,
        now,
        undefined,
      );
    });
  }

  releaseSync(owner: Owner, leaseId: string): boolean {
    const db = this.ensureDb();
    let removed = false;
    this.transaction(() => {
      const row = db
        .prepare('SELECT run_id, agent_id FROM window_leases WHERE lease_id = ?')
        .get(leaseId) as { run_id: string; agent_id: string } | undefined;
      if (row === undefined || !ownerMatches(row, owner)) return;
      db.prepare('DELETE FROM window_leases WHERE lease_id = ?').run(leaseId);
      db.prepare('DELETE FROM desktop_foreground WHERE lease_id = ?').run(leaseId);
      removed = true;
    });
    if (removed) this.localLeases.delete(leaseId);
    return removed;
  }

  releaseOwnerSync(owner: Owner | string): number {
    const db = this.ensureDb();
    let removed = 0;
    this.transaction(() => {
      if (typeof owner === 'string') {
        const ids = db
          .prepare('SELECT lease_id FROM window_leases WHERE run_id = ?')
          .all(owner) as unknown as Array<{ lease_id: string }>;
        for (const id of ids) this.localLeases.delete(id.lease_id);
        const result = db.prepare('DELETE FROM window_leases WHERE run_id = ?').run(owner);
        db.prepare('DELETE FROM desktop_foreground WHERE run_id = ?').run(owner);
        db.prepare('DELETE FROM lease_waiters WHERE run_id = ?').run(owner);
        removed = Number(result.changes);
        return;
      }
      const ids = db
        .prepare('SELECT lease_id FROM window_leases WHERE run_id = ? AND agent_id = ?')
        .all(owner.runId, owner.agentId) as unknown as Array<{ lease_id: string }>;
      for (const id of ids) this.localLeases.delete(id.lease_id);
      const result = db
        .prepare('DELETE FROM window_leases WHERE run_id = ? AND agent_id = ?')
        .run(owner.runId, owner.agentId);
      db.prepare('DELETE FROM desktop_foreground WHERE run_id = ? AND agent_id = ?').run(
        owner.runId,
        owner.agentId,
      );
      db.prepare('DELETE FROM lease_waiters WHERE run_id = ? AND agent_id = ?').run(
        owner.runId,
        owner.agentId,
      );
      removed = Number(result.changes);
    });
    return removed;
  }

  releaseRunSync(runId: string): number {
    return this.releaseOwnerSync(runId);
  }

  validateSync(
    owner: Owner,
    leaseId: string,
    key?: WindowKey,
    options: LeaseValidateOptions = {},
  ): LeaseResult {
    this.ensureDb();
    return this.transaction(() => {
      const now = this.sweepInTx();
      if (!Number.isFinite(now)) return failure('stale');
      const row = this.leaseRow(leaseId);
      if (row === undefined) return failure('stale');
      if (!ownerMatches(row, owner)) return failure('denied');
      if (key !== undefined && !sameKey(keyOfRow(row), key)) {
        this.deleteLeaseRow(leaseId);
        return failure('stale');
      }
      if (options.scopeRev !== undefined && row.scope_rev !== options.scopeRev) {
        this.deleteLeaseRow(leaseId);
        return failure('stale');
      }
      return { ok: true, lease: leaseOfRow(row) };
    });
  }

  renewSync(
    owner: Owner,
    leaseId: string,
    options: LeaseValidateOptions & { key?: WindowKey } = {},
  ): LeaseResult {
    const db = this.ensureDb();
    return this.transaction(() => {
      const now = this.sweepInTx();
      if (!Number.isFinite(now)) return failure('stale');
      const row = this.leaseRow(leaseId);
      if (row === undefined) return failure('stale');
      if (!ownerMatches(row, owner)) return failure('denied');
      if (options.key !== undefined && !sameKey(keyOfRow(row), options.key)) {
        this.deleteLeaseRow(leaseId);
        return failure('stale');
      }
      if (options.scopeRev !== undefined && row.scope_rev !== options.scopeRev) {
        this.deleteLeaseRow(leaseId);
        return failure('stale');
      }
      const expiresMs = now + this.ttlMs;
      db.prepare('UPDATE window_leases SET expires_ms = ?, expires_at = ? WHERE lease_id = ?').run(
        expiresMs,
        nowIso(expiresMs),
        leaseId,
      );
      db.prepare('UPDATE desktop_foreground SET expires_ms = ? WHERE lease_id = ?').run(
        expiresMs,
        leaseId,
      );
      const updated = this.leaseRow(leaseId);
      return updated === undefined ? failure('stale') : { ok: true, lease: leaseOfRow(updated) };
    });
  }

  list(): readonly WindowLease[] {
    const db = this.ensureDb();
    return this.transaction(() => {
      this.sweepInTx();
      const rows = db
        .prepare('SELECT * FROM window_leases ORDER BY acquired_ms ASC, lease_id ASC')
        .all() as unknown as LeaseRow[];
      return rows.map(leaseOfRow);
    });
  }

  get(leaseId: string): WindowLease | undefined {
    const db = this.ensureDb();
    return this.transaction(() => {
      this.sweepInTx();
      const row = db.prepare('SELECT * FROM window_leases WHERE lease_id = ?').get(leaseId) as
        | LeaseRow
        | undefined;
      return row === undefined ? undefined : leaseOfRow(row);
    });
  }

  holderOf(window: WindowKey | string, mode: LeaseMode = 'write'): WindowLease | undefined {
    return this.list().find((lease) => {
      const matchesWindow =
        typeof window === 'string'
          ? lease.windowKey.hwndHex.toLowerCase() === window.toLowerCase()
          : sameKey(lease.windowKey, window);
      return matchesWindow && lease.mode === mode;
    });
  }

  /** Force a sweep (expiry, dead process, clock anomaly, abandoned waiters). */
  sweep(): void {
    this.transaction(() => {
      this.sweepInTx();
    });
  }

  /** Renew every lease acquired by this manager instance (10 s timer path). */
  renewOwned(): number {
    if (this.localLeases.size === 0) return 0;
    const db = this.ensureDb();
    return this.transaction(() => {
      const now = this.sweepInTx();
      if (!Number.isFinite(now)) {
        this.localLeases.clear();
        return 0;
      }
      let renewed = 0;
      for (const [leaseId, owner] of [...this.localLeases]) {
        const row = this.leaseRow(leaseId);
        if (row === undefined || !ownerMatches(row, owner)) {
          this.localLeases.delete(leaseId);
          continue;
        }
        const expiresMs = now + this.ttlMs;
        db.prepare(
          'UPDATE window_leases SET expires_ms = ?, expires_at = ? WHERE lease_id = ?',
        ).run(expiresMs, nowIso(expiresMs), leaseId);
        db.prepare('UPDATE desktop_foreground SET expires_ms = ? WHERE lease_id = ?').run(
          expiresMs,
          leaseId,
        );
        renewed += 1;
      }
      return renewed;
    });
  }

  /* ---------------------------------------------------- foreground arbiter */

  claimForegroundSync(
    owner: Owner,
    leaseId: string,
    key: WindowKey,
    options: LeaseValidateOptions = {},
  ): LeaseResult {
    const db = this.ensureDb();
    return this.transaction(() => {
      const now = this.sweepInTx();
      if (!Number.isFinite(now)) return failure('stale');
      const row = this.leaseRow(leaseId);
      if (row === undefined) return failure('stale');
      if (!ownerMatches(row, owner)) return failure('denied');
      if (!sameKey(keyOfRow(row), key)) return failure('stale');
      if (options.scopeRev !== undefined && row.scope_rev !== options.scopeRev) {
        return failure('stale');
      }
      if (row.mode !== 'write') return failure('denied');
      const existing = this.foregroundRow(key.desktopId);
      if (existing !== undefined && !ownerMatches(existing, owner)) return failure('busy');
      db.prepare(
        `INSERT INTO desktop_foreground
           (desktop_id, run_id, agent_id, lease_id, hwnd_hex, acquired_ms, expires_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(desktop_id) DO UPDATE SET
           run_id = excluded.run_id,
           agent_id = excluded.agent_id,
           lease_id = excluded.lease_id,
           hwnd_hex = excluded.hwnd_hex,
           acquired_ms = excluded.acquired_ms,
           expires_ms = excluded.expires_ms`,
      ).run(key.desktopId, owner.runId, owner.agentId, leaseId, key.hwndHex, now, row.expires_ms);
      return { ok: true, lease: leaseOfRow(row) };
    });
  }

  verifyForegroundSync(owner: Owner, leaseId: string, key: WindowKey): LeaseResult {
    const db = this.ensureDb();
    return this.transaction(() => {
      const now = this.sweepInTx();
      if (!Number.isFinite(now)) return failure('stale');
      const holder = this.foregroundRow(key.desktopId);
      if (holder === undefined) return failure('stale');
      if (!ownerMatches(holder, owner)) return failure('denied');
      if (
        holder.lease_id !== leaseId ||
        holder.hwnd_hex.toLowerCase() !== key.hwndHex.toLowerCase()
      ) {
        return failure('stale');
      }
      const row = this.leaseRow(leaseId);
      if (row === undefined || !ownerMatches(row, owner) || !sameKey(keyOfRow(row), key)) {
        this.clearForegroundForLease(leaseId);
        return failure('stale');
      }
      return { ok: true, lease: leaseOfRow(row) };
    });
  }

  foregroundHolder(desktopId: string): ForegroundHolder | undefined {
    const db = this.ensureDb();
    return this.transaction(() => {
      this.sweepInTx();
      const row = this.foregroundRow(desktopId);
      if (row === undefined) return undefined;
      return {
        desktopId: row.desktop_id,
        owner: { runId: row.run_id, agentId: row.agent_id },
        leaseId: row.lease_id,
        hwndHex: row.hwnd_hex,
      };
    });
  }

  releaseForegroundSync(owner: Owner | string, desktopId?: string): number {
    const db = this.ensureDb();
    return this.transaction(() => {
      if (typeof owner === 'string') {
        const result =
          desktopId === undefined
            ? db.prepare('DELETE FROM desktop_foreground WHERE run_id = ?').run(owner)
            : db
                .prepare('DELETE FROM desktop_foreground WHERE run_id = ? AND desktop_id = ?')
                .run(owner, desktopId);
        return Number(result.changes);
      }
      const result =
        desktopId === undefined
          ? db
              .prepare('DELETE FROM desktop_foreground WHERE run_id = ? AND agent_id = ?')
              .run(owner.runId, owner.agentId)
          : db
              .prepare(
                'DELETE FROM desktop_foreground WHERE run_id = ? AND agent_id = ? AND desktop_id = ?',
              )
              .run(owner.runId, owner.agentId, desktopId);
      return Number(result.changes);
    });
  }

  clearForegroundForLease(leaseId: string): void {
    const db = this.ensureDb();
    db.prepare('DELETE FROM desktop_foreground WHERE lease_id = ?').run(leaseId);
  }

  close(): void {
    if (this.renewTimer !== undefined) {
      clearInterval(this.renewTimer);
      this.renewTimer = undefined;
    }
    this.closed = true;
    this.localLeases.clear();
    try {
      this.db?.close();
    } catch {
      // Already closed.
    }
    this.db = undefined;
    if (sharedManager === this) sharedManager = undefined;
  }

  /* ------------------------------------------------------------- internals */

  private ensureDb(): DatabaseSync {
    if (this.closed) throw new Error('window lease manager is closed');
    if (this.db !== undefined) return this.db;
    if (this.dbPath !== ':memory:') {
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    if (this.dbPath !== ':memory:') {
      try {
        db.exec('PRAGMA journal_mode = WAL');
      } catch {
        // Some filesystems refuse WAL; rollback journal still serializes.
      }
    }
    db.exec(SCHEMA_SQL);
    this.db = db;
    return db;
  }

  private transaction<T>(fn: () => T): T {
    const db = this.ensureDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Transaction may already be rolled back by SQLite.
      }
      throw error;
    }
  }

  private sweepInTx(): number {
    const db = this.ensureDb();
    const now = Math.floor(this.clock());
    if (!Number.isFinite(now)) {
      db.exec(
        'DELETE FROM window_leases; DELETE FROM desktop_foreground; DELETE FROM lease_waiters;',
      );
      return now;
    }
    const meta = db.prepare("SELECT value FROM lease_meta WHERE key = 'last_now_ms'").get() as
      | { value?: string }
      | undefined;
    const last = meta?.value === undefined ? undefined : Number(meta.value);
    if (last !== undefined && Number.isFinite(last) && now < last) {
      // Clock moved backwards: every outstanding lease is untrustworthy.
      db.exec(
        'DELETE FROM window_leases; DELETE FROM desktop_foreground; DELETE FROM lease_waiters;',
      );
    }
    db.prepare(
      "INSERT INTO lease_meta (key, value) VALUES ('last_now_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(now));
    db.prepare('DELETE FROM window_leases WHERE expires_ms <= ?').run(now);
    const rows = db.prepare('SELECT * FROM window_leases').all() as unknown as LeaseRow[];
    for (const row of rows) {
      if (!this.isProcessAlive(row.pid, row.process_started_at)) {
        this.deleteLeaseRow(row.lease_id);
      }
    }
    db.prepare(
      'DELETE FROM desktop_foreground WHERE expires_ms <= ? OR lease_id NOT IN (SELECT lease_id FROM window_leases)',
    ).run(now);
    // Waiters are wall-clock bounded; a crashed waiter must not block FCFS.
    db.prepare('DELETE FROM lease_waiters WHERE created_ms + ? <= ?').run(
      this.waitTimeoutMs + 1_000,
      Date.now(),
    );
    return now;
  }

  private attemptAcquireInTx(
    owner: Owner,
    key: WindowKey,
    mode: LeaseMode,
    scopeRev: number,
    now: number,
    waiterId: string | undefined,
  ): LeaseResult {
    const db = this.ensureDb();
    const resourceKey = resourceKeyOf(key);
    if (!this.isHeadWaiter(resourceKey, waiterId)) return failure('busy');
    this.purgeStaleGeneration(resourceKey, key);
    const rows = db
      .prepare('SELECT * FROM window_leases WHERE resource_key = ?')
      .all(resourceKey) as unknown as LeaseRow[];
    if (mode === 'write') {
      const conflict = rows.find((row) => !ownerMatches(row, owner));
      if (conflict !== undefined) return failure('busy');
      const ownWrite = rows.find(
        (row) => ownerMatches(row, owner) && row.mode === 'write' && row.scope_rev === scopeRev,
      );
      if (ownWrite !== undefined) return this.extendExisting(ownWrite, now);
      for (const row of rows) {
        if (ownerMatches(row, owner)) this.deleteLeaseRow(row.lease_id);
      }
    } else {
      const conflict = rows.find((row) => row.mode === 'write' && !ownerMatches(row, owner));
      if (conflict !== undefined) return failure('busy');
      const own = rows.find((row) => ownerMatches(row, owner) && row.scope_rev === scopeRev);
      if (own !== undefined) return this.extendExisting(own, now);
      for (const row of rows) {
        if (ownerMatches(row, owner)) this.deleteLeaseRow(row.lease_id);
      }
    }
    return this.insertLease(owner, key, mode, scopeRev, now);
  }

  private attemptSwitchInTx(
    owner: Owner,
    leaseId: string,
    key: WindowKey,
    mode: LeaseMode,
    scopeRev: number,
    now: number,
    waiterId: string | undefined,
  ): LeaseResult {
    const db = this.ensureDb();
    const resourceKey = resourceKeyOf(key);
    if (!this.isHeadWaiter(resourceKey, waiterId)) return failure('busy');
    const previous = this.leaseRow(leaseId);
    if (previous === undefined) return failure('stale');
    if (!ownerMatches(previous, owner)) return failure('denied');
    // Purge older-generation leases on the target, but never the lease being switched.
    const targetRows = (
      db
        .prepare('SELECT * FROM window_leases WHERE resource_key = ?')
        .all(resourceKey) as unknown as LeaseRow[]
    ).filter((row) => row.lease_id !== leaseId && !sameKey(keyOfRow(row), key));
    for (const row of targetRows) this.deleteLeaseRow(row.lease_id);
    const rows = (
      db
        .prepare('SELECT * FROM window_leases WHERE resource_key = ?')
        .all(resourceKey) as unknown as LeaseRow[]
    ).filter((row) => row.lease_id !== leaseId);
    if (mode === 'write') {
      if (rows.some((row) => !ownerMatches(row, owner))) return failure('busy');
    } else if (rows.some((row) => row.mode === 'write' && !ownerMatches(row, owner))) {
      return failure('busy');
    }
    // Success: replace the old lease and any own target leases with a new id.
    this.deleteLeaseRow(leaseId);
    for (const row of rows) {
      if (ownerMatches(row, owner)) this.deleteLeaseRow(row.lease_id);
    }
    return this.insertLease(owner, key, mode, scopeRev, now);
  }

  private isHeadWaiter(resourceKey: string, waiterId: string | undefined): boolean {
    const db = this.ensureDb();
    const head = db
      .prepare(
        'SELECT waiter_id FROM lease_waiters WHERE resource_key = ? ORDER BY ticket ASC LIMIT 1',
      )
      .get(resourceKey) as { waiter_id: string } | undefined;
    if (head === undefined) return true;
    return waiterId !== undefined && head.waiter_id === waiterId;
  }

  private purgeStaleGeneration(resourceKey: string, key: WindowKey): void {
    const db = this.ensureDb();
    const rows = db
      .prepare('SELECT * FROM window_leases WHERE resource_key = ?')
      .all(resourceKey) as unknown as LeaseRow[];
    for (const row of rows) {
      if (!sameKey(keyOfRow(row), key)) this.deleteLeaseRow(row.lease_id);
    }
  }

  private insertLease(
    owner: Owner,
    key: WindowKey,
    mode: LeaseMode,
    scopeRev: number,
    now: number,
  ): LeaseResult {
    const db = this.ensureDb();
    const leaseId = randomUUID();
    const expiresMs = now + this.ttlMs;
    db.prepare(
      `INSERT INTO window_leases
         (lease_id, run_id, agent_id, desktop_id, pid, process_started_at, hwnd_hex,
          generation, account_scope, resource_key, mode, scope_rev, acquired_at, expires_at,
          acquired_ms, expires_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      leaseId,
      owner.runId,
      owner.agentId,
      key.desktopId,
      key.pid,
      key.processStartedAt,
      key.hwndHex,
      key.generation,
      key.accountScope,
      resourceKeyOf(key),
      mode,
      scopeRev,
      nowIso(now),
      nowIso(expiresMs),
      now,
      expiresMs,
    );
    this.localLeases.set(leaseId, owner);
    this.startRenewalTimer();
    const row = this.leaseRow(leaseId);
    if (row === undefined) return failure('stale');
    return { ok: true, lease: leaseOfRow(row) };
  }

  private extendExisting(row: LeaseRow, now: number): LeaseResult {
    const db = this.ensureDb();
    const expiresMs = now + this.ttlMs;
    db.prepare('UPDATE window_leases SET expires_ms = ?, expires_at = ? WHERE lease_id = ?').run(
      expiresMs,
      nowIso(expiresMs),
      row.lease_id,
    );
    db.prepare('UPDATE desktop_foreground SET expires_ms = ? WHERE lease_id = ?').run(
      expiresMs,
      row.lease_id,
    );
    const updated = this.leaseRow(row.lease_id);
    return updated === undefined ? failure('stale') : { ok: true, lease: leaseOfRow(updated) };
  }

  private leaseRow(leaseId: string): LeaseRow | undefined {
    return this.ensureDb().prepare('SELECT * FROM window_leases WHERE lease_id = ?').get(leaseId) as
      | LeaseRow
      | undefined;
  }

  private foregroundRow(desktopId: string): ForegroundRow | undefined {
    return this.ensureDb()
      .prepare('SELECT * FROM desktop_foreground WHERE desktop_id = ?')
      .get(desktopId) as ForegroundRow | undefined;
  }

  private deleteLeaseRow(leaseId: string): void {
    const db = this.ensureDb();
    db.prepare('DELETE FROM window_leases WHERE lease_id = ?').run(leaseId);
    db.prepare('DELETE FROM desktop_foreground WHERE lease_id = ?').run(leaseId);
    this.localLeases.delete(leaseId);
  }

  private enqueueWaiter(owner: Owner, resourceKey: string): string {
    const db = this.ensureDb();
    const waiterId = randomUUID();
    db.prepare(
      'INSERT INTO lease_waiters (waiter_id, resource_key, run_id, agent_id, created_ms) VALUES (?, ?, ?, ?, ?)',
    ).run(waiterId, resourceKey, owner.runId, owner.agentId, Date.now());
    return waiterId;
  }

  private removeWaiter(waiterId: string): void {
    if (this.db === undefined) return;
    try {
      this.db.prepare('DELETE FROM lease_waiters WHERE waiter_id = ?').run(waiterId);
    } catch {
      // Connection already closed.
    }
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    if (isAbortedSignal(signal)) {
      resolve(false);
      return promise;
    }
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => done(false);
    const timer = setTimeout(() => done(true), Math.max(1, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
    return promise;
  }

  private startRenewalTimer(): void {
    if (!this.autoRenew || this.renewTimer !== undefined) return;
    this.renewTimer = setInterval(() => {
      try {
        this.renewOwned();
      } catch {
        // A closed or locked database must not crash the host timer.
      }
    }, this.renewIntervalMs);
    this.renewTimer.unref?.();
  }
}

let sharedManager: WindowLeaseManager | undefined;

/**
 * Process-wide default coordinator lease table. Every RunContext that is not
 * explicitly injected shares this instance, and separate GUI/CLI processes
 * share the same user-scoped SQLite file.
 */
export function sharedWindowLeaseManager(): WindowLeaseManager {
  sharedManager ??= new WindowLeaseManager();
  return sharedManager;
}

/** Test seam: close and forget the process-wide shared manager. */
export function resetSharedWindowLeaseManager(): void {
  sharedManager?.close();
  sharedManager = undefined;
}
