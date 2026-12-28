import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { type ExecutionRef, executionRefSchema } from '../../contracts/execution.js';
import {
  MODEL_ATTEMPT_STATUSES,
  type ModelAttemptCeiling,
  type ModelAttemptCost,
  type ModelAttemptOutcome,
  type ModelAttemptStatus,
  type ModelAttemptTokenUsage,
  modelAttemptCeilingSchema,
  modelAttemptCostSchema,
  modelAttemptOutcomeSchema,
  modelAttemptStatusSchema,
  modelAttemptTokenUsageSchema,
} from '../../contracts/model.js';
import { type BudgetSnapshot, budgetSnapshotSchema } from '../../contracts/run.js';
import {
  appendLineDurable,
  isErrnoCode,
  withDataRootLock,
  writeFileAtomic,
} from '../trace/fs-utils.js';
import { accountAttemptCost, accountAttemptTokens } from './budget.js';
import type { Clock } from './ports.js';

/**
 * Per-attempt usage ledger (0.2.0, T08).
 *
 * Every provider request records its token estimate before it is sent and
 * settles with the observed usage afterwards. Records live in
 * `<run>/attempts.jsonl` (append-only, fsynced per line) and cumulative usage
 * in `<run>/budget.json` (atomic replace).
 *
 * Recovery retains an estimate for sends with unknown token usage and marks
 * them pending reconciliation rather than treating the missing usage as zero.
 */

export const ATTEMPT_LEDGER_SCHEMA_VERSION = 1;
export const ATTEMPTS_FILE = 'attempts.jsonl';
export const BUDGET_FILE = 'budget.json';

export const ATTEMPT_STATUSES = MODEL_ATTEMPT_STATUSES;
export const attemptStatusSchema = modelAttemptStatusSchema;
export type AttemptStatus = ModelAttemptStatus;

export const ceilingSchema = modelAttemptCeilingSchema;
export type Ceiling = ModelAttemptCeiling;

export const attemptTokenUsageSchema = modelAttemptTokenUsageSchema;
export type AttemptTokenUsageInput = ModelAttemptTokenUsage;

export const attemptCostSchema = modelAttemptCostSchema;
export type AttemptCostInput = ModelAttemptCost;

export const attemptOutcomeSchema = modelAttemptOutcomeSchema;
export type AttemptOutcome = ModelAttemptOutcome;

export const settlementAccountingSchema = z.strictObject({
  tokenAccounting: z.enum(['known', 'unknown']),
  uncachedInputTokens: z.number().int().nonnegative().nullable(),
  cacheReadTokens: z.number().int().nonnegative().nullable(),
  cacheWriteTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable(),
  tokenReason: z.string().min(1).optional(),
  costAccounting: z.enum(['known', 'unknown']),
  costUsd: z.number().nonnegative().nullable(),
  costReason: z.string().min(1).optional(),
  conservativeHoldTokens: z.number().int().nonnegative(),
  pendingReconciliation: z.boolean(),
});
export type SettlementAccounting = z.infer<typeof settlementAccountingSchema>;

const reserveLineSchema = z.strictObject({
  schemaVersion: z.literal(ATTEMPT_LEDGER_SCHEMA_VERSION),
  type: z.literal('reserve'),
  attemptId: z.string().min(1),
  ref: executionRefSchema,
  // Persisted V1 ceilings can contain retired cost and deadline fields.
  ceiling: z.object(ceilingSchema.shape),
  reservedAt: z.iso.datetime(),
});
type ReserveLine = z.infer<typeof reserveLineSchema>;

const settleLineSchema = z.strictObject({
  schemaVersion: z.literal(ATTEMPT_LEDGER_SCHEMA_VERSION),
  type: z.literal('settle'),
  attemptId: z.string().min(1),
  outcome: attemptOutcomeSchema,
  // The persisted accounting can contain retired cost holds. Project from the raw outcome.
  accounting: z.object(settlementAccountingSchema.shape),
  settledAt: z.iso.datetime(),
});
type SettleLine = z.infer<typeof settleLineSchema>;

const ledgerLineSchema = z.discriminatedUnion('type', [reserveLineSchema, settleLineSchema]);
type LedgerLine = z.infer<typeof ledgerLineSchema>;

export type LedgerAttempt = {
  attemptId: string;
  ref: ExecutionRef;
  ceiling: Ceiling;
  reservedAt: string;
  status: 'open' | 'settled';
  settledAt: string | null;
  outcome: AttemptOutcome | null;
  accounting: SettlementAccounting | null;
  pendingReconciliation: boolean;
};

export type TokenCategoryTotals = {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
};

export type AttemptBudgetSnapshot = BudgetSnapshot & {
  attempts: number;
  settledAttempts: number;
  openAttempts: number;
  unknownTokenAttempts: number;
  unknownCostAttempts: number;
  pendingReconciliation: string[];
  tokensByCategory: TokenCategoryTotals;
  knownSubtotal: number;
  reservedTokens: number;
  /** At least one send reported more tokens than estimated. */
  overdrawn: boolean;
};

export type AttemptBudgetTotals = Omit<AttemptBudgetSnapshot, 'stepsUsed' | 'durationMs'>;

/**
 * Narrow an extended attempt snapshot to the strict base `BudgetSnapshot`
 * stored in checkpoints and `budget.updated` events.
 */
export function projectBudgetSnapshot(snapshot: AttemptBudgetSnapshot): BudgetSnapshot {
  return budgetSnapshotSchema.parse({
    stepsUsed: snapshot.stepsUsed,
    durationMs: snapshot.durationMs,
    tokensUsed: snapshot.tokensUsed,
    costUsed: snapshot.costUsed,
  });
}

// Only run identity, steps and clock state are authoritative in budget.json.
// The rest is a projection of the append log, including in older V1 files.
const budgetMetaSchema = z.object({
  schemaVersion: z.literal(ATTEMPT_LEDGER_SCHEMA_VERSION),
  runId: z.string().min(1).optional(),
  startedAt: z.number().int().nonnegative(),
  pausedMs: z.number().int().nonnegative(),
  pauseStartedAt: z.number().int().nonnegative().nullable(),
  stepsUsed: z.number().int().nonnegative(),
});

type AttemptEntry = {
  reserve: ReserveLine;
  settle?: SettleLine;
};

type LedgerMeta = {
  startedAt: number;
  pausedMs: number;
  pauseStartedAt: number | null;
  stepsUsed: number;
  runId?: string;
};

type BudgetProjection = {
  attempts: LedgerAttempt[];
  totals: AttemptBudgetTotals;
  snapshot: AttemptBudgetSnapshot;
};

export type AttemptLedgerOptions = {
  /** Directory holding attempts.jsonl and budget.json (one run, or one setup session). */
  runDir: string;
  clock: Clock;
  runId?: string;
  /** Root run start in epoch ms; defaults to the clock at first open. */
  startedAt?: number;
  /** Test seam for deterministic attempt ids. */
  idFactory?: () => string;
};

/** Directory for settings/probe attempts, kept separate from run attempts. */
export function setupSessionDir(dataRoot: string): string {
  return path.join(path.resolve(dataRoot), 'setup');
}

export function attemptLedgerPaths(runDir: string): {
  dir: string;
  attemptsPath: string;
  budgetPath: string;
} {
  const dir = path.resolve(runDir);
  return {
    dir,
    attemptsPath: path.join(dir, ATTEMPTS_FILE),
    budgetPath: path.join(dir, BUDGET_FILE),
  };
}

function ceilingTokenTotal(ceiling: Ceiling): number {
  return ceiling.maxInputTokens + ceiling.maxOutputTokens;
}

/**
 * Compute the accounting view of one terminal outcome. This function is pure so
 * budget.json can always be recomputed from the raw outcome stored in
 * attempts.jsonl.
 */
export function accountOutcome(outcome: AttemptOutcome, ceiling: Ceiling): SettlementAccounting {
  const forcedUnknown = outcome.status === 'unknown';
  const tokens =
    forcedUnknown || outcome.usage === null || outcome.usage === undefined
      ? {
          status: 'unknown' as const,
          reason: forcedUnknown ? 'outcome_unknown' : 'usage_missing',
        }
      : accountAttemptTokens(outcome.usage);
  const cost =
    forcedUnknown || outcome.cost === null || outcome.cost === undefined
      ? {
          status: 'unknown' as const,
          reason: forcedUnknown ? 'outcome_unknown' : 'cost_missing',
        }
      : accountAttemptCost(outcome.cost);

  return {
    tokenAccounting: tokens.status,
    uncachedInputTokens: tokens.status === 'known' ? tokens.uncachedInputTokens : null,
    cacheReadTokens: tokens.status === 'known' ? tokens.cacheReadTokens : null,
    cacheWriteTokens: tokens.status === 'known' ? tokens.cacheWriteTokens : null,
    outputTokens: tokens.status === 'known' ? tokens.outputTokens : null,
    totalTokens: tokens.status === 'known' ? tokens.totalTokens : null,
    ...(tokens.status === 'unknown' ? { tokenReason: tokens.reason } : {}),
    costAccounting: cost.status,
    costUsd: cost.status === 'known' ? cost.amountUsd : null,
    ...(cost.status === 'unknown' ? { costReason: cost.reason } : {}),
    conservativeHoldTokens: tokens.status === 'unknown' ? ceilingTokenTotal(ceiling) : 0,
    pendingReconciliation: tokens.status === 'unknown' || cost.status === 'unknown',
  };
}

function projectBudget(
  entries: Map<string, AttemptEntry>,
  meta: LedgerMeta,
  now: number,
): BudgetProjection {
  const attempts: LedgerAttempt[] = [];
  const pendingReconciliation: string[] = [];
  const category = {
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
  };
  let settledAttempts = 0;
  let openAttempts = 0;
  let unknownTokenAttempts = 0;
  let unknownCostAttempts = 0;
  let tokensUsed = 0;
  let knownSubtotal = 0;
  let reservedTokens = 0;
  let overdrawn = false;

  for (const [attemptId, entry] of entries) {
    const ceiling = entry.reserve.ceiling;
    const ceilingTokens = ceilingTokenTotal(ceiling);

    if (entry.settle === undefined) {
      openAttempts += 1;
      reservedTokens += ceilingTokens;
      pendingReconciliation.push(attemptId);
      attempts.push({
        attemptId,
        ref: entry.reserve.ref,
        ceiling,
        reservedAt: entry.reserve.reservedAt,
        status: 'open',
        settledAt: null,
        outcome: null,
        accounting: null,
        pendingReconciliation: true,
      });
      continue;
    }

    settledAttempts += 1;
    const outcome = entry.settle.outcome;
    const accounting = accountOutcome(outcome, ceiling);
    if (accounting.tokenAccounting === 'known') {
      const total = accounting.totalTokens ?? 0;
      tokensUsed += total;
      category.uncachedInputTokens += accounting.uncachedInputTokens ?? 0;
      category.cacheReadTokens += accounting.cacheReadTokens ?? 0;
      category.cacheWriteTokens += accounting.cacheWriteTokens ?? 0;
      category.outputTokens += accounting.outputTokens ?? 0;
      if (total > ceilingTokens) overdrawn = true;
    } else {
      unknownTokenAttempts += 1;
      reservedTokens += accounting.conservativeHoldTokens;
    }
    if (accounting.costAccounting === 'known') {
      knownSubtotal += accounting.costUsd ?? 0;
    } else {
      unknownCostAttempts += 1;
    }
    if (accounting.pendingReconciliation) pendingReconciliation.push(attemptId);
    attempts.push({
      attemptId,
      ref: entry.reserve.ref,
      ceiling,
      reservedAt: entry.reserve.reservedAt,
      status: 'settled',
      settledAt: entry.settle.settledAt,
      outcome,
      accounting,
      pendingReconciliation: accounting.pendingReconciliation,
    });
  }

  const activePause = meta.pauseStartedAt === null ? 0 : Math.max(0, now - meta.pauseStartedAt);
  const durationMs = Math.max(0, Math.floor(now - meta.startedAt - meta.pausedMs - activePause));
  const costUsed =
    openAttempts > 0 || unknownCostAttempts > 0 || settledAttempts === 0 ? null : knownSubtotal;
  const totals: AttemptBudgetTotals = {
    attempts: attempts.length,
    settledAttempts,
    openAttempts,
    unknownTokenAttempts,
    unknownCostAttempts,
    pendingReconciliation,
    tokensUsed,
    tokensByCategory: category,
    costUsed,
    knownSubtotal,
    reservedTokens,
    overdrawn,
  };
  const snapshot = { ...totals, stepsUsed: meta.stepsUsed, durationMs };
  return { attempts, totals, snapshot };
}

async function readLedgerLines(attemptsPath: string): Promise<LedgerLine[]> {
  let text: string;
  try {
    text = await readFile(attemptsPath, 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return [];
    throw error;
  }
  const lines: LedgerLine[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      // A crash can tear the last append. The reserve that would have preceded a
      // sent request is fsynced first, so ignoring a torn tail never releases a hold.
      continue;
    }
    if (
      typeof raw === 'object' &&
      raw !== null &&
      'schemaVersion' in raw &&
      raw.schemaVersion !== ATTEMPT_LEDGER_SCHEMA_VERSION
    ) {
      throw new CapyAgentError(
        ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
        `attempt ledger ${attemptsPath} uses an unsupported schema version`,
      );
    }
    const parsed = ledgerLineSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `invalid attempt ledger record in ${attemptsPath}`,
        { cause: parsed.error },
      );
    }
    lines.push(parsed.data);
  }
  return lines;
}

function indexAttemptEntries(lines: readonly LedgerLine[]): Map<string, AttemptEntry> {
  const entries = new Map<string, AttemptEntry>();
  for (const line of lines) {
    if (line.type === 'reserve') {
      if (!entries.has(line.attemptId)) entries.set(line.attemptId, { reserve: line });
      continue;
    }
    const entry = entries.get(line.attemptId);
    if (entry === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `attempt ${line.attemptId} settled without a reserve record`,
      );
    }
    // Exactly one terminal takes effect; duplicate terminals are ignored so a
    // retried settle after a crash can never double-charge.
    if (entry.settle === undefined) entry.settle = line;
  }
  return entries;
}

function parseCeiling(ceiling: Ceiling): Ceiling {
  const parsed = ceilingSchema.safeParse(ceiling);
  if (!parsed.success) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid attempt ceiling', {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function parseOutcome(outcome: AttemptOutcome): AttemptOutcome {
  const parsed = attemptOutcomeSchema.safeParse(outcome);
  if (!parsed.success) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid attempt outcome', {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

export class AttemptLedger {
  readonly runDir: string;
  readonly attemptsPath: string;
  readonly budgetPath: string;
  private readonly options: AttemptLedgerOptions;
  private readonly clock: Clock;
  private readonly lockName = '.attempt-ledger.lock';

  constructor(options: AttemptLedgerOptions) {
    this.options = options;
    this.clock = options.clock;
    const paths = attemptLedgerPaths(options.runDir);
    this.runDir = paths.dir;
    this.attemptsPath = paths.attemptsPath;
    this.budgetPath = paths.budgetPath;
  }

  /** Open and reconcile materialized state from attempts.jsonl (crash recovery). */
  static async open(options: AttemptLedgerOptions): Promise<AttemptLedger> {
    const ledger = new AttemptLedger(options);
    await ledger.reconcile();
    return ledger;
  }

  private lock<T>(fn: () => Promise<T>): Promise<T> {
    return withDataRootLock(this.runDir, fn, { lockName: this.lockName });
  }

  private async readMeta(now: number): Promise<LedgerMeta> {
    let text: string;
    try {
      text = await readFile(this.budgetPath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        return {
          startedAt: this.options.startedAt ?? now,
          pausedMs: 0,
          pauseStartedAt: null,
          stepsUsed: 0,
          ...(this.options.runId === undefined ? {} : { runId: this.options.runId }),
        };
      }
      throw error;
    }
    const parsed = budgetMetaSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, 'invalid budget.json', {
        cause: parsed.error,
      });
    }
    const file = parsed.data;
    const runId = file.runId ?? this.options.runId;
    return {
      startedAt: file.startedAt,
      pausedMs: file.pausedMs,
      pauseStartedAt: file.pauseStartedAt,
      stepsUsed: file.stepsUsed,
      ...(runId === undefined ? {} : { runId }),
    };
  }

  private async loadState(now: number): Promise<{
    meta: LedgerMeta;
    entries: Map<string, AttemptEntry>;
  }> {
    const meta = await this.readMeta(now);
    const lines = await readLedgerLines(this.attemptsPath);
    return { meta, entries: indexAttemptEntries(lines) };
  }

  private async appendRecord(serialized: string): Promise<void> {
    let prefix = '';
    try {
      const existing = await readFile(this.attemptsPath, 'utf8');
      if (existing.length > 0 && !existing.endsWith('\n')) prefix = '\n';
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
    }
    await appendLineDurable(this.attemptsPath, `${prefix}${serialized}\n`);
  }

  private async writeBudget(
    meta: LedgerMeta,
    projection: BudgetProjection,
    now: number,
  ): Promise<void> {
    const file = {
      schemaVersion: ATTEMPT_LEDGER_SCHEMA_VERSION,
      ...meta,
      updatedAt: new Date(now).toISOString(),
      ...projection,
    };
    await writeFileAtomic(this.budgetPath, `${JSON.stringify(file, null, 2)}\n`);
  }

  /**
   * Persist the attempt identity and token estimate before the caller sends it.
   */
  async reserve(ref: ExecutionRef, ceiling: Ceiling): Promise<string> {
    const parsedRef = executionRefSchema.safeParse(ref);
    if (!parsedRef.success) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid execution ref', {
        cause: parsedRef.error,
      });
    }
    const parsedCeiling = parseCeiling(ceiling);
    return this.lock(async () => {
      const now = this.clock.now();
      const { meta, entries } = await this.loadState(now);
      let attemptId = (this.options.idFactory ?? (() => `attempt-${randomUUID()}`))();
      if (typeof attemptId !== 'string' || attemptId.length === 0) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'idFactory returned an empty id');
      }
      if (entries.has(attemptId)) {
        if (this.options.idFactory !== undefined) {
          throw new CapyAgentError(
            ERROR.CONTRACT_PARAM_INVALID,
            `duplicate attempt id ${attemptId}`,
          );
        }
        attemptId = `attempt-${randomUUID()}`;
      }
      const reserveLine: ReserveLine = {
        schemaVersion: ATTEMPT_LEDGER_SCHEMA_VERSION,
        type: 'reserve',
        attemptId,
        ref: parsedRef.data,
        ceiling: parsedCeiling,
        reservedAt: new Date(now).toISOString(),
      };
      await this.appendRecord(JSON.stringify(reserveLine));
      entries.set(attemptId, { reserve: reserveLine });
      const nextProjection = projectBudget(entries, meta, now);
      await this.writeBudget(meta, nextProjection, now);
      return attemptId;
    });
  }

  /**
   * Settle one attempt exactly once. Repeating the call with the same id is
   * idempotent: the first terminal record stays authoritative and no tokens or
   * cost are charged twice.
   */
  async settle(attemptId: string, outcome: AttemptOutcome): Promise<AttemptBudgetSnapshot> {
    if (attemptId.length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'attempt id must not be empty');
    }
    return this.lock(async () => {
      const now = this.clock.now();
      const { meta, entries } = await this.loadState(now);
      const entry = entries.get(attemptId);
      if (entry === undefined) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `cannot settle unknown attempt ${attemptId}`,
        );
      }
      if (entry.settle !== undefined) return projectBudget(entries, meta, now).snapshot;
      const parsedOutcome = parseOutcome(outcome);
      const accounting = accountOutcome(parsedOutcome, entry.reserve.ceiling);
      const settleLine: SettleLine = {
        schemaVersion: ATTEMPT_LEDGER_SCHEMA_VERSION,
        type: 'settle',
        attemptId,
        outcome: parsedOutcome,
        accounting,
        settledAt: new Date(now).toISOString(),
      };
      await this.appendRecord(JSON.stringify(settleLine));
      entry.settle = settleLine;
      const nextProjection = projectBudget(entries, meta, now);
      await this.writeBudget(meta, nextProjection, now);
      return nextProjection.snapshot;
    });
  }

  /** Count one decision round. */
  async recordStep(count = 1): Promise<void> {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'step count must be non-negative');
    }
    await this.lock(async () => {
      const now = this.clock.now();
      const { meta, entries } = await this.loadState(now);
      meta.stepsUsed += count;
      const projection = projectBudget(entries, meta, now);
      await this.writeBudget(meta, projection, now);
    });
  }

  /** Exclude paused wall-clock time from run duration (idempotent). */
  async pause(): Promise<void> {
    await this.lock(async () => {
      const now = this.clock.now();
      const { meta, entries } = await this.loadState(now);
      if (meta.pauseStartedAt !== null) return;
      meta.pauseStartedAt = now;
      const projection = projectBudget(entries, meta, now);
      await this.writeBudget(meta, projection, now);
    });
  }

  /** Resume root wall-clock accounting; paused spans never count. */
  async resume(): Promise<void> {
    await this.lock(async () => {
      const now = this.clock.now();
      const { meta, entries } = await this.loadState(now);
      if (meta.pauseStartedAt === null) return;
      meta.pausedMs += Math.max(0, now - meta.pauseStartedAt);
      meta.pauseStartedAt = null;
      const projection = projectBudget(entries, meta, now);
      await this.writeBudget(meta, projection, now);
    });
  }

  /** Cumulative usage snapshot (recomputed from the append-only log). */
  async snapshot(): Promise<AttemptBudgetSnapshot> {
    return this.lock(async () => {
      const now = this.clock.now();
      const { entries, meta } = await this.loadState(now);
      return projectBudget(entries, meta, now).snapshot;
    });
  }

  async listAttempts(): Promise<LedgerAttempt[]> {
    return this.lock(async () => {
      const now = this.clock.now();
      const { entries, meta } = await this.loadState(now);
      return projectBudget(entries, meta, now).attempts;
    });
  }

  /**
   * Rebuild budget.json from attempts.jsonl, preserving open holds and paused
   * clock state. Does not release pending reservations.
   */
  async reconcile(): Promise<AttemptBudgetSnapshot> {
    return this.lock(async () => {
      const now = this.clock.now();
      const { meta, entries } = await this.loadState(now);
      const projection = projectBudget(entries, meta, now);
      await this.writeBudget(meta, projection, now);
      return projection.snapshot;
    });
  }
}
