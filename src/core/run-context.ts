import { createHash } from 'node:crypto';
import type { Frame, WindowBinding } from '../contracts/device.js';
import type { LeaseMode, Owner } from '../contracts/execution.js';
import type { BudgetSnapshot } from '../contracts/run.js';
import {
  FRAME_OBSERVATION_TTL_MS,
  type LeaseRef,
  type LeaseResult,
  MAX_ACTIVE_OBSERVATIONS,
  type ObservationKind,
  type ObservationRef,
  type ObservationSource,
  type RunObservation,
  type WindowKey,
  type WindowLease,
  WORKSPACE_OBSERVATION_TTL_MS,
} from '../contracts/run-context.js';
import { sharedWindowLeaseManager, type WindowLeaseManager } from './window-lease.js';

/**
 * Unified RunContext (0.2.0, I-01): one execution plane shared by Work and
 * window runs. Owns:
 *  - tagged observations with source, scope, expiry and evidence hash;
 *  - window bindings stored per owner/lease (multi-owner, multi-window);
 *  - the lease table injected by the desktop coordinator;
 *  - budget and trace coordinates (read-only references owned by the loop).
 *
 * T12: frame/input observations expire after at most two seconds, terminal and
 * file observations after at most thirty seconds (or immediately when their
 * workspace version changes). Only 64 active observations are retained; older
 * entries stay available for trace inspection only.
 */

const FRAME_KINDS: Readonly<Record<string, true>> = {
  window_frame: true,
  ocr: true,
  template: true,
  input: true,
};

export type ObservationFreshness =
  | 'fresh'
  | 'refreshed'
  | 'missing'
  | 'expired'
  | 'owner_mismatch'
  | 'lease_stale'
  | 'scope_changed'
  | 'generation_changed'
  | 'environment_changed'
  | 'workspace_changed'
  | 'semantic_changed'
  | 'effect_changed';

export type ObservationRevalidation =
  | {
      readonly ok: true;
      readonly status: 'fresh' | 'refreshed';
      readonly observation: RunObservation;
      readonly ref: ObservationRef;
    }
  | {
      readonly ok: false;
      readonly status: Exclude<ObservationFreshness, 'fresh' | 'refreshed'>;
      readonly observationId: string;
      readonly reason: string;
    };

type StoredObservation = {
  readonly observation: RunObservation;
  readonly owner: Owner;
  readonly leaseId?: string;
  readonly targetId?: string;
  readonly generation: number;
  readonly scopeRev: number;
  readonly envDigest?: string;
  readonly workspaceVersion?: string;
  readonly semanticDigest?: string;
  readonly actionDigest?: string;
  readonly order: number;
};

type BindingEntry = {
  readonly binding: WindowBinding;
  readonly windowKey: WindowKey;
  readonly owner: Owner;
  readonly leaseId?: string;
  readonly targetId?: string;
  readonly scopeRev: number;
  readonly envDigest?: string;
};

export type BindingOptions = {
  readonly owner?: Owner;
  readonly leaseId?: string;
  readonly targetId?: string;
  readonly scopeRev?: number;
  readonly envDigest?: string;
};

export type ObservationMetadata = {
  readonly owner?: Owner;
  readonly leaseId?: string;
  readonly targetId?: string;
  readonly scopeRev?: number;
  readonly generation?: number;
  readonly evidenceHash?: string;
  readonly envDigest?: string;
  readonly workspaceVersion?: string;
  /** Canonical digest of the semantic content (anchors/OCR/subject). */
  readonly semanticDigest?: string;
  /** Digest of the planned action/effect the observation is meant for. */
  readonly actionDigest?: string;
};

export type ObservationRefreshInput = {
  readonly now: string;
  readonly owner?: Owner;
  readonly leaseId?: string;
  readonly targetId?: string;
  readonly evidenceHash?: string;
  readonly data?: Record<string, unknown>;
  readonly semanticDigest?: string;
  readonly actionDigest?: string;
  readonly windowKey?: WindowKey;
  readonly generation?: number;
  readonly envDigest?: string;
  readonly workspaceVersion?: string;
  readonly scopeRev?: number;
  readonly summary?: string;
};

export type RunContextSnapshot = {
  readonly runId: string;
  readonly mode: string;
  readonly binding?: WindowBinding;
  readonly bindings: readonly {
    readonly owner: Owner;
    readonly leaseId?: string;
    readonly targetId?: string;
    readonly binding: WindowBinding;
    readonly windowKey: WindowKey;
  }[];
  readonly activeObservations: readonly RunObservation[];
  readonly staleObservations: readonly RunObservation[];
  readonly leases: readonly WindowLease[];
  readonly traceSeq: number;
  readonly budget?: BudgetSnapshot;
};

function stableCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableCanonical);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry !== undefined) sorted[key] = stableCanonical(entry);
    }
    return sorted;
  }
  return value;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function stableDigest(value: unknown): string {
  return sha256Hex(JSON.stringify(stableCanonical(value) ?? null));
}

/**
 * Frame freshness check shared by observation, probe verification and desktop
 * assertions: a frame older than two seconds (or from the future beyond that
 * tolerance) must not drive a dispatch or verdict.
 */
export function frameFreshness(
  frame: Pick<Frame, 'capturedAt'>,
  nowMs: number,
  maxAgeMs: number = FRAME_OBSERVATION_TTL_MS,
): { readonly fresh: boolean; readonly ageMs: number | undefined } {
  const captured = parseTime(frame.capturedAt);
  if (captured === undefined) return { fresh: false, ageMs: undefined };
  const ageMs = nowMs - captured;
  return { fresh: ageMs <= maxAgeMs && ageMs >= -maxAgeMs, ageMs };
}

/** Stable semantic fingerprint used to decide whether a refreshed frame is equivalent. */
export function observationSemanticDigest(data: Record<string, unknown> | undefined): string {
  if (data === undefined) return stableDigest(null);
  const semantic: Record<string, unknown> = {};
  for (const key of [
    'subject',
    'anchors',
    'ocr',
    'text',
    'regions',
    'windowLabel',
    'clientArea',
    'captureMode',
  ]) {
    if (data[key] !== undefined) semantic[key] = data[key];
  }
  return stableDigest(semantic);
}

function sameOwner(a: Owner, b: Owner): boolean {
  return a.runId === b.runId && a.agentId === b.agentId;
}

function ownerKey(owner: Owner): string {
  return `${owner.runId}\u0000${owner.agentId}`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export class RunContext {
  readonly runId: string;
  readonly mode: string;
  readonly owner: Owner;
  readonly scopeRev: number;
  readonly leases: WindowLeaseManager;
  readonly coordinator:
    | { readonly leases: WindowLeaseManager; releaseOwner?(owner: Owner | string): Promise<number> }
    | undefined;

  private readonly active: StoredObservation[] = [];
  private readonly stale: StoredObservation[] = [];
  private readonly bindings = new Map<string, BindingEntry>();
  private defaultBindingKey: string | undefined;
  private sequence = 0;
  private order = 0;
  private traceSeq = 0;
  private budget: BudgetSnapshot | undefined;

  constructor(args: {
    runId: string;
    mode: string;
    agentId?: string;
    owner?: Owner;
    scopeRev?: number;
    leases?: WindowLeaseManager;
    coordinator?: {
      readonly leases: WindowLeaseManager;
      releaseOwner?(owner: Owner | string): Promise<number>;
    };
    maxActiveObservations?: number;
  }) {
    this.runId = args.runId;
    this.mode = args.mode;
    this.owner = args.owner ?? { runId: args.runId, agentId: args.agentId ?? 'main' };
    this.scopeRev = args.scopeRev ?? 0;
    this.leases = args.leases ?? args.coordinator?.leases ?? sharedWindowLeaseManager();
    this.coordinator = args.coordinator;
  }

  /* ------------------------------------------------------------ bindings */

  private bindingMapKey(args: { owner: Owner; leaseId?: string; targetId?: string }): string {
    if (args.leaseId !== undefined) return `lease:${args.leaseId}`;
    if (args.targetId !== undefined) return `target:${ownerKey(args.owner)}:${args.targetId}`;
    return `owner:${ownerKey(args.owner)}`;
  }

  private recordBinding(
    binding: WindowBinding,
    key: WindowKey,
    options: BindingOptions = {},
  ): BindingEntry {
    const owner = options.owner ?? this.owner;
    const entry: BindingEntry = {
      binding,
      windowKey: key,
      owner,
      scopeRev: options.scopeRev ?? this.scopeRev,
      ...(options.leaseId === undefined ? {} : { leaseId: options.leaseId }),
      ...(options.targetId === undefined ? {} : { targetId: options.targetId }),
      ...(options.envDigest === undefined ? {} : { envDigest: options.envDigest }),
    };
    const mapKey = this.bindingMapKey({
      owner,
      ...(entry.leaseId === undefined ? {} : { leaseId: entry.leaseId }),
      ...(entry.targetId === undefined ? {} : { targetId: entry.targetId }),
    });
    this.bindings.set(mapKey, entry);
    if (entry.leaseId !== undefined) {
      // An explicit lease binding also answers the default/owner query.
      this.bindings.set(`owner:${ownerKey(owner)}`, entry);
      this.defaultBindingKey = `owner:${ownerKey(owner)}`;
    } else if (entry.targetId !== undefined) {
      this.bindings.set(`owner:${ownerKey(owner)}`, entry);
      this.defaultBindingKey = `owner:${ownerKey(owner)}`;
    } else {
      this.defaultBindingKey = mapKey;
    }
    return entry;
  }

  private derivedWindowKey(binding: WindowBinding): WindowKey {
    return {
      desktopId: 'desktop:default',
      pid: binding.pid,
      processStartedAt: binding.processStartedAt ?? binding.boundAt,
      hwndHex: binding.hwndHex,
      generation: 0,
      accountScope: 'default',
    };
  }

  /**
   * Attach a binding. Legacy callers pass only `(binding, windowKey)`; T12
   * owners/leases pass `options` and can hold several windows at once.
   */
  attachBinding(binding: WindowBinding, windowKey?: WindowKey, options: BindingOptions = {}): void {
    const key = windowKey ?? this.derivedWindowKey(binding);
    this.recordBinding(binding, key, options);
  }

  /** Bind an acquired lease to its claimed window and device environment. */
  bindLease(
    lease: WindowLease,
    binding: WindowBinding,
    options: { targetId?: string; envDigest?: string } = {},
  ): void {
    this.recordBinding(binding, lease.windowKey, {
      owner: lease.owner,
      leaseId: lease.leaseId,
      scopeRev: lease.scopeRev,
      ...(options.targetId === undefined ? {} : { targetId: options.targetId }),
      ...(options.envDigest === undefined ? {} : { envDigest: options.envDigest }),
    });
  }

  private findBinding(
    leaseId: string | undefined,
    owner: Owner = this.owner,
  ): BindingEntry | undefined {
    if (leaseId !== undefined) {
      const direct = this.bindings.get(`lease:${leaseId}`);
      if (direct !== undefined) return direct;
      // A lease id generated by the coordinator is authoritative; fall back to
      // the owner's binding only when the caller did not pass one.
      const ownerEntry = this.bindings.get(`owner:${ownerKey(owner)}`);
      if (ownerEntry !== undefined) return ownerEntry;
      return undefined;
    }
    const fallback =
      this.defaultBindingKey === undefined ? undefined : this.bindings.get(this.defaultBindingKey);
    return fallback ?? this.bindings.get(`owner:${ownerKey(owner)}`);
  }

  bindingForLease(leaseId: string, owner: Owner = this.owner): WindowBinding | undefined {
    return this.findBinding(leaseId, owner)?.binding;
  }

  windowKeyForLease(leaseId: string, owner: Owner = this.owner): WindowKey | undefined {
    return this.findBinding(leaseId, owner)?.windowKey;
  }

  /**
   * Strict lookup for lease-bound device work: no owner/default fallback, so a
   * switched lease can never borrow the previous window's binding or frame.
   */
  leaseBinding(leaseId: string):
    | {
        readonly binding: WindowBinding;
        readonly windowKey: WindowKey;
        readonly targetId?: string;
        readonly envDigest?: string;
      }
    | undefined {
    const entry = this.bindings.get(`lease:${leaseId}`);
    if (entry === undefined) return undefined;
    return {
      binding: entry.binding,
      windowKey: entry.windowKey,
      ...(entry.targetId === undefined ? {} : { targetId: entry.targetId }),
      ...(entry.envDigest === undefined ? {} : { envDigest: entry.envDigest }),
    };
  }

  activeBinding(owner?: Owner): WindowBinding | undefined {
    if (owner !== undefined) {
      return this.bindings.get(`owner:${ownerKey(owner)}`)?.binding;
    }
    return this.findBinding(undefined, this.owner)?.binding;
  }

  activeBindings(): readonly BindingEntry[] {
    const seen = new Set<string>();
    const list: BindingEntry[] = [];
    for (const [key, entry] of this.bindings) {
      if (seedSeen(seen, entry)) continue;
      void key;
      list.push(entry);
    }
    return list;
  }

  activeWindowKey(): WindowKey | undefined {
    return this.findBinding(undefined, this.owner)?.windowKey;
  }

  detachBinding(args: { leaseId?: string; owner?: Owner } = {}): boolean {
    if (args.leaseId !== undefined) {
      const entry = this.bindings.get(`lease:${args.leaseId}`);
      if (entry === undefined) return false;
      this.bindings.delete(`lease:${args.leaseId}`);
      for (const [key, candidate] of this.bindings) {
        if (candidate === entry) this.bindings.delete(key);
      }
      if (this.defaultBindingKey !== undefined && !this.bindings.has(this.defaultBindingKey)) {
        this.defaultBindingKey = undefined;
      }
      this.dropLeaseObservations(args.leaseId);
      return true;
    }
    const owner = args.owner ?? this.owner;
    let removed = false;
    for (const [key, entry] of [...this.bindings]) {
      if (sameOwner(entry.owner, owner)) {
        this.bindings.delete(key);
        this.dropLeaseObservations(entry.leaseId);
        removed = true;
      }
    }
    if (this.defaultBindingKey !== undefined && !this.bindings.has(this.defaultBindingKey)) {
      this.defaultBindingKey = undefined;
    }
    return removed;
  }

  /* -------------------------------------------------------------- leases */

  /**
   * Synchronous single-attempt lease used by the existing loop. The lease id
   * is generated by the coordinator; `leaseId`/`now` are legacy inputs.
   */
  acquireLease(args: {
    leaseId?: string;
    owner?: Owner | string;
    mode: LeaseMode;
    now?: string;
    scopeRev?: number;
  }): LeaseResult {
    const owner: Owner =
      args.owner === undefined
        ? this.owner
        : typeof args.owner === 'string'
          ? { runId: args.owner, agentId: 'main' }
          : args.owner;
    const entry = this.findBinding(args.leaseId, owner);
    if (entry === undefined) return { ok: false, code: 'stale' };
    return this.leases.acquireSync(owner, entry.windowKey, args.mode, {
      scopeRev: args.scopeRev ?? entry.scopeRev,
    });
  }

  validateLease(leaseId: string, options: { scopeRev?: number; owner?: Owner } = {}): LeaseResult {
    const owner = options.owner ?? this.owner;
    const entry = this.findBinding(leaseId, owner);
    const lease = this.leases.get(leaseId);
    const key = entry?.windowKey ?? lease?.windowKey;
    if (key === undefined) return { ok: false, code: 'stale' };
    return this.leases.validateSync(owner, leaseId, key, {
      scopeRev: options.scopeRev ?? entry?.scopeRev ?? lease?.scopeRev ?? 0,
    });
  }

  renewLease(leaseId: string, owner: Owner = this.owner): LeaseResult {
    const entry = this.findBinding(leaseId, owner);
    const lease = this.leases.get(leaseId);
    const key = entry?.windowKey ?? lease?.windowKey;
    return this.leases.renewSync(owner, leaseId, {
      ...(key === undefined ? {} : { key }),
      scopeRev: entry?.scopeRev ?? lease?.scopeRev ?? 0,
    });
  }

  releaseLease(leaseId: string, owner: Owner = this.owner): boolean {
    const entry = this.bindings.get(`lease:${leaseId}`);
    const ownerToUse = entry?.owner ?? owner;
    const released = this.leases.releaseSync(ownerToUse, leaseId);
    this.detachBinding({ leaseId });
    return released;
  }

  releaseOwner(owner: Owner | string = this.owner): number {
    const released = this.leases.releaseOwnerSync(owner);
    if (typeof owner === 'string') {
      for (const entry of [...this.bindings.values()]) {
        if (entry.owner.runId === owner) {
          this.bindings.delete(`lease:${entry.leaseId ?? ''}`);
          this.bindings.delete(`owner:${ownerKey(entry.owner)}`);
        }
      }
      this.dropOwnerObservations(owner);
    } else {
      this.detachBinding({ owner });
      this.dropOwnerObservations(owner);
      this.bindings.delete(`owner:${ownerKey(owner)}`);
    }
    this.defaultBindingKey = undefined;
    return released;
  }

  /** Async cleanup used on every run exit (all leases + bindings + observations). */
  async dispose(): Promise<number> {
    let released = 0;
    if (this.coordinator?.releaseOwner !== undefined) {
      released = await this.coordinator.releaseOwner(this.owner).catch(() => 0);
    } else {
      released = this.leases.releaseOwnerSync(this.owner);
    }
    this.bindings.clear();
    this.defaultBindingKey = undefined;
    this.active.length = 0;
    this.stale.length = 0;
    return released;
  }

  leaseRefOf(
    leaseId: string,
    target?: { targetId?: string; label?: string },
  ): LeaseRef | undefined {
    const lease = this.leases.get(leaseId);
    if (lease === undefined) return undefined;
    const entry = this.findBinding(leaseId, lease.owner);
    return {
      leaseId: lease.leaseId,
      ...(target?.targetId === undefined
        ? entry?.targetId === undefined
          ? {}
          : { targetId: entry.targetId }
        : { targetId: target.targetId }),
      mode: lease.mode,
      label:
        target?.label ??
        entry?.binding.title ??
        entry?.binding.processName ??
        lease.windowKey.hwndHex,
      generation: lease.windowKey.generation,
      scopeRev: lease.scopeRev,
      expiresAt: lease.expiresAt,
    };
  }

  /* -------------------------------------------------------- observations */

  private ttlFor(kind: ObservationKind, requestedTtlMs: number | undefined): number {
    const ceiling =
      FRAME_KINDS[kind] === true ? FRAME_OBSERVATION_TTL_MS : WORKSPACE_OBSERVATION_TTL_MS;
    if (requestedTtlMs === undefined) return ceiling;
    return Math.max(0, Math.min(requestedTtlMs, ceiling));
  }

  private toStored(args: {
    observation: RunObservation;
    owner: Owner;
    metadata: ObservationMetadata;
  }): StoredObservation {
    const { observation, owner, metadata } = args;
    const scope = observation.scope;
    return {
      observation,
      owner,
      ...(scope?.leaseId === undefined ? {} : { leaseId: scope.leaseId }),
      ...(scope?.targetId === undefined ? {} : { targetId: scope.targetId }),
      generation: observation.generation ?? 0,
      scopeRev: scope?.scopeRev ?? metadata.scopeRev ?? this.scopeRev,
      ...(scope?.envDigest === undefined ? {} : { envDigest: scope.envDigest }),
      ...(scope?.workspaceVersion === undefined
        ? {}
        : { workspaceVersion: scope.workspaceVersion }),
      ...(metadata.semanticDigest === undefined ? {} : { semanticDigest: metadata.semanticDigest }),
      ...(metadata.actionDigest === undefined ? {} : { actionDigest: metadata.actionDigest }),
      order: ++this.order,
    };
  }

  private pushStale(stored: StoredObservation): void {
    this.stale.push(stored);
    if (this.stale.length > MAX_ACTIVE_OBSERVATIONS) {
      this.stale.splice(0, this.stale.length - MAX_ACTIVE_OBSERVATIONS);
    }
  }

  private prune(nowMs: number): void {
    for (let index = this.active.length - 1; index >= 0; index -= 1) {
      const entry = this.active[index];
      if (entry === undefined) continue;
      const expires = parseTime(entry.observation.expiresAt);
      if (expires !== undefined && expires <= nowMs) {
        this.active.splice(index, 1);
        this.pushStale(entry);
      }
    }
    const limit = MAX_ACTIVE_OBSERVATIONS;
    while (this.active.length > limit) {
      const evicted = this.active.shift();
      if (evicted !== undefined) this.pushStale(evicted);
    }
  }

  recordObservation(args: {
    kind: ObservationKind;
    label?: string;
    summary: string;
    capturedAt: string;
    ttlMs?: number;
    evidence?: RunObservation['evidence'];
    data?: Record<string, unknown>;
    maxObservations?: number;
    metadata?: ObservationMetadata;
  }): RunObservation {
    const nowMs = parseTime(args.capturedAt) ?? Date.now();
    this.prune(nowMs);
    this.sequence += 1;
    const metadata = args.metadata ?? {};
    const owner = metadata.owner ?? this.owner;
    const source: ObservationSource = {
      kind: args.kind,
      label: args.label ?? args.kind,
    };
    const ttl = this.ttlFor(args.kind, args.ttlMs);
    const expiresAt = iso(nowMs + ttl);
    const evidenceHash =
      metadata.evidenceHash ??
      args.evidence?.frameSha256 ??
      sha256Hex(JSON.stringify(stableCanonical(args.data ?? { summary: args.summary }) ?? null));
    const scope = {
      owner,
      ...(metadata.leaseId === undefined ? {} : { leaseId: metadata.leaseId }),
      ...(metadata.targetId === undefined ? {} : { targetId: metadata.targetId }),
      scopeRev: metadata.scopeRev ?? this.scopeRev,
      ...(metadata.workspaceVersion === undefined
        ? {}
        : { workspaceVersion: metadata.workspaceVersion }),
      ...(metadata.envDigest === undefined ? {} : { envDigest: metadata.envDigest }),
    };
    const observation: RunObservation = {
      id: `obs-${this.sequence}`,
      source,
      capturedAt: args.capturedAt,
      expiresAt,
      summary: args.summary,
      ...(args.evidence === undefined ? {} : { evidence: args.evidence }),
      ...(args.data === undefined ? {} : { data: args.data }),
      scope,
      generation: metadata.generation ?? 0,
      evidenceHash,
    };
    const stored = this.toStored({
      observation,
      owner,
      metadata: {
        ...metadata,
        ...(metadata.semanticDigest === undefined && args.data !== undefined
          ? { semanticDigest: observationSemanticDigest(args.data) }
          : {}),
      },
    });
    this.active.push(stored);
    const limit = Math.min(
      args.maxObservations ?? MAX_ACTIVE_OBSERVATIONS,
      MAX_ACTIVE_OBSERVATIONS,
    );
    while (this.active.length > limit) {
      const evicted = this.active.shift();
      if (evicted !== undefined) this.pushStale(evicted);
    }
    return observation;
  }

  private storedById(id: string): StoredObservation | undefined {
    return (
      this.active.find((entry) => entry.observation.id === id) ??
      this.stale.find((entry) => entry.observation.id === id)
    );
  }

  observationRefOf(observation: RunObservation): ObservationRef {
    const stored = this.storedById(observation.id);
    const scope = observation.scope;
    const owner = stored?.owner ?? scope?.owner ?? this.owner;
    void owner;
    const expiresAt =
      observation.expiresAt ??
      iso((parseTime(observation.capturedAt) ?? Date.now()) + FRAME_OBSERVATION_TTL_MS);
    const evidenceHash =
      observation.evidenceHash ??
      observation.evidence?.frameSha256 ??
      sha256Hex(observation.summary);
    const ref: ObservationRef = {
      observationId: observation.id,
      kind: observation.source.kind,
      label: observation.source.label,
      capturedAt: observation.capturedAt,
      expiresAt,
      evidenceHash,
      generation: observation.generation ?? stored?.generation ?? 0,
      scopeRev: scope?.scopeRev ?? stored?.scopeRev ?? this.scopeRev,
      ...(scope?.leaseId === undefined && stored?.leaseId === undefined
        ? {}
        : { leaseId: scope?.leaseId ?? stored?.leaseId }),
      ...(scope?.targetId === undefined && stored?.targetId === undefined
        ? {}
        : { targetId: scope?.targetId ?? stored?.targetId }),
    };
    return ref;
  }

  observationById(id: string): RunObservation | undefined {
    return this.storedById(id)?.observation;
  }

  /**
   * Record the planned action digest on an existing observation before asking
   * for approval, so a later re-fetch can detect changed planned parameters.
   */
  observationActionDigest(observationId: string): string | undefined {
    return this.storedById(observationId)?.actionDigest;
  }

  setObservationActionDigest(observationId: string, actionDigest: string): boolean {
    const index = this.active.findIndex((entry) => entry.observation.id === observationId);
    if (index === -1) return false;
    const current = this.active[index];
    if (current === undefined) return false;
    this.active[index] = { ...current, actionDigest };
    return true;
  }

  private filterObservations(
    entries: readonly StoredObservation[],
    filter?: { owner?: Owner; leaseId?: string; targetId?: string; kind?: ObservationKind },
  ): StoredObservation[] {
    return entries.filter((entry) => {
      if (filter?.owner !== undefined && !sameOwner(entry.owner, filter.owner)) return false;
      if (filter?.leaseId !== undefined && entry.leaseId !== filter.leaseId) return false;
      if (filter?.targetId !== undefined && entry.targetId !== filter.targetId) return false;
      if (filter?.kind !== undefined && entry.observation.source.kind !== filter.kind) return false;
      return true;
    });
  }

  activeObservations(
    now: string,
    filter?: { owner?: Owner; leaseId?: string; targetId?: string; kind?: ObservationKind },
  ): readonly RunObservation[] {
    const nowMs = parseTime(now) ?? Date.now();
    this.prune(nowMs);
    return this.filterObservations(this.active, filter).map((entry) => entry.observation);
  }

  staleObservations(
    now: string,
    filter?: { owner?: Owner; leaseId?: string; targetId?: string },
  ): readonly RunObservation[] {
    const nowMs = parseTime(now) ?? Date.now();
    this.prune(nowMs);
    return this.filterObservations(this.stale, filter).map((entry) => entry.observation);
  }

  allObservations(): readonly RunObservation[] {
    return [...this.active, ...this.stale]
      .sort((left, right) => left.order - right.order)
      .map((entry) => entry.observation);
  }

  observationsForLease(leaseId: string, now: string): readonly RunObservation[] {
    return this.activeObservations(now, { leaseId });
  }

  private dropLeaseObservations(leaseId: string | undefined): void {
    if (leaseId === undefined) return;
    for (let index = this.active.length - 1; index >= 0; index -= 1) {
      if (this.active[index]?.leaseId === leaseId) {
        const [removed] = this.active.splice(index, 1);
        if (removed !== undefined) this.pushStale(removed);
      }
    }
  }

  private dropOwnerObservations(owner: Owner | string): void {
    const matches = (entry: StoredObservation): boolean =>
      typeof owner === 'string' ? entry.owner.runId === owner : sameOwner(entry.owner, owner);
    for (let index = this.active.length - 1; index >= 0; index -= 1) {
      const entry = this.active[index];
      if (entry !== undefined && matches(entry)) {
        const [removed] = this.active.splice(index, 1);
        if (removed !== undefined) this.pushStale(removed);
      }
    }
  }

  /**
   * Re-check an observation immediately before dispatch. A fresh frame with the
   * same subject, anchors and planned parameters replaces only the observation
   * reference; a changed generation/environment/workspace/effect or expired
   * observation fails with a structured reason and must never dispatch.
   */
  revalidateObservation(
    observationId: string,
    args: {
      now: string;
      owner?: Owner;
      leaseId?: string;
      targetId?: string;
      windowKey?: WindowKey;
      generation?: number;
      envDigest?: string;
      workspaceVersion?: string;
      scopeRev?: number;
      actionDigest?: string;
      evidenceHash?: string;
      data?: Record<string, unknown>;
      semanticDigest?: string;
      summary?: string;
    },
  ): ObservationRevalidation {
    const stored = this.storedById(observationId);
    if (stored === undefined) {
      return {
        ok: false,
        status: 'missing',
        observationId,
        reason: 'observation is unknown or was evicted',
      };
    }
    const fail = (
      status: Exclude<ObservationFreshness, 'fresh' | 'refreshed'>,
      reason: string,
    ): ObservationRevalidation => ({ ok: false, status, observationId, reason });

    const owner = args.owner ?? this.owner;
    if (!sameOwner(stored.owner, owner)) {
      return fail('owner_mismatch', 'observation belongs to a different run/agent');
    }
    if (args.scopeRev !== undefined && args.scopeRev !== stored.scopeRev) {
      return fail('scope_changed', 'configuration scope revision changed');
    }
    if (args.leaseId !== undefined && stored.leaseId !== args.leaseId) {
      return fail('owner_mismatch', 'observation belongs to a different lease');
    }
    if (args.targetId !== undefined && stored.targetId !== args.targetId) {
      return fail('generation_changed', 'target reference changed');
    }
    if (stored.leaseId !== undefined) {
      const leaseCheck = this.validateLease(stored.leaseId, {
        owner: stored.owner,
        scopeRev: args.scopeRev ?? stored.scopeRev,
      });
      if (!leaseCheck.ok) {
        return fail('lease_stale', `lease is no longer valid (${leaseCheck.code})`);
      }
    }
    const generation = args.generation ?? args.windowKey?.generation;
    if (generation !== undefined && generation !== stored.generation) {
      return fail('generation_changed', 'window generation changed');
    }
    if (
      args.windowKey !== undefined &&
      stored.leaseId !== undefined &&
      this.windowKeyForLease(stored.leaseId, stored.owner) !== undefined
    ) {
      const live = this.windowKeyForLease(stored.leaseId, stored.owner);
      if (
        live !== undefined &&
        (live.generation !== args.windowKey.generation ||
          live.hwndHex.toLowerCase() !== args.windowKey.hwndHex.toLowerCase() ||
          live.pid !== args.windowKey.pid)
      ) {
        return fail('generation_changed', 'window identity changed');
      }
    }
    if (
      args.envDigest !== undefined &&
      stored.envDigest !== undefined &&
      args.envDigest !== stored.envDigest
    ) {
      return fail('environment_changed', 'window environment fingerprint changed');
    }
    if (
      args.workspaceVersion !== undefined &&
      stored.workspaceVersion !== undefined &&
      args.workspaceVersion !== stored.workspaceVersion
    ) {
      return fail('workspace_changed', 'workspace version changed');
    }
    if (
      args.actionDigest !== undefined &&
      stored.actionDigest !== undefined &&
      args.actionDigest !== stored.actionDigest
    ) {
      return fail('effect_changed', 'planned effect changed after approval');
    }

    const incomingSemantic =
      args.semanticDigest ??
      (args.data === undefined ? undefined : observationSemanticDigest(args.data));
    if (
      incomingSemantic !== undefined &&
      stored.semanticDigest !== undefined &&
      incomingSemantic !== stored.semanticDigest
    ) {
      return fail('semantic_changed', 'observed subject/anchors/region semantics changed');
    }

    const nowMs = parseTime(args.now) ?? Date.now();
    const previousExpiry = parseTime(stored.observation.expiresAt);
    const expired = previousExpiry !== undefined && previousExpiry <= nowMs;

    if (
      incomingSemantic === undefined &&
      args.evidenceHash === undefined &&
      args.data === undefined
    ) {
      if (expired) return fail('expired', 'observation expired without a fresh frame');
      return {
        ok: true,
        status: 'fresh',
        observation: stored.observation,
        ref: this.observationRefOf(stored.observation),
      };
    }

    const summary = args.summary ?? stored.observation.summary;
    const data = args.data ?? stored.observation.data;
    const evidenceHash =
      args.evidenceHash ??
      stored.observation.evidenceHash ??
      stored.observation.evidence?.frameSha256 ??
      sha256Hex(summary);
    const envDigest = args.envDigest ?? stored.envDigest;
    const workspaceVersion = args.workspaceVersion ?? stored.workspaceVersion;
    const semanticDigest = incomingSemantic ?? stored.semanticDigest;
    const actionDigest = stored.actionDigest ?? args.actionDigest;
    const refreshed = this.recordObservation({
      kind: stored.observation.source.kind,
      label: stored.observation.source.label,
      summary,
      capturedAt: args.now,
      ...(data === undefined ? {} : { data }),
      ...(stored.observation.evidence === undefined
        ? {}
        : { evidence: stored.observation.evidence }),
      metadata: {
        owner: stored.owner,
        ...(stored.leaseId === undefined ? {} : { leaseId: stored.leaseId }),
        ...(stored.targetId === undefined ? {} : { targetId: stored.targetId }),
        scopeRev: stored.scopeRev,
        generation: stored.generation,
        evidenceHash,
        ...(envDigest === undefined ? {} : { envDigest }),
        ...(workspaceVersion === undefined ? {} : { workspaceVersion }),
        ...(semanticDigest === undefined ? {} : { semanticDigest }),
        ...(actionDigest === undefined ? {} : { actionDigest }),
      },
    });
    // The previous observation is superseded; keep it for trace only.
    this.supersede(observationId);
    return {
      ok: true,
      status: 'refreshed',
      observation: refreshed,
      ref: this.observationRefOf(refreshed),
    };
  }

  private supersede(observationId: string): void {
    for (let index = this.active.length - 1; index >= 0; index -= 1) {
      if (this.active[index]?.observation.id === observationId) {
        const [removed] = this.active.splice(index, 1);
        if (removed !== undefined) this.pushStale(removed);
        return;
      }
    }
  }

  /* --------------------------------------------------- trace and budget */

  recordTraceSeq(seq: number): void {
    this.traceSeq = Math.max(this.traceSeq, seq);
  }

  traceSequence(): number {
    return this.traceSeq;
  }

  updateBudget(snapshot: BudgetSnapshot): void {
    this.budget = snapshot;
  }

  budgetSnapshot(): BudgetSnapshot | undefined {
    return this.budget;
  }

  snapshot(now: string): RunContextSnapshot {
    const binding = this.activeBinding();
    const budget = this.budget;
    const bindings = this.activeBindings().map((entry) => ({
      owner: entry.owner,
      ...(entry.leaseId === undefined ? {} : { leaseId: entry.leaseId }),
      ...(entry.targetId === undefined ? {} : { targetId: entry.targetId }),
      binding: entry.binding,
      windowKey: entry.windowKey,
    }));
    return {
      runId: this.runId,
      mode: this.mode,
      ...(binding === undefined ? {} : { binding }),
      bindings,
      activeObservations: this.activeObservations(now),
      staleObservations: this.staleObservations(now),
      leases: this.leases.list(),
      traceSeq: this.traceSeq,
      ...(budget === undefined ? {} : { budget }),
    };
  }
}

function seedSeen(seen: Set<string>, entry: BindingEntry): boolean {
  const key = `${entry.owner.runId}\u0000${entry.owner.agentId}\u0000${entry.leaseId ?? ''}\u0000${entry.targetId ?? ''}\u0000${entry.binding.bindingId}`;
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}
