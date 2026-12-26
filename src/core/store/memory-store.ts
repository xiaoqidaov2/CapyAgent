import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  MEMORY_DEFAULT_RETENTION_MS,
  MEMORY_MAX_RECALL,
  MEMORY_MAX_RECALL_TOKENS,
  MEMORY_SCHEMA_VERSION,
  type MemoryFact,
  type MemoryFactInput,
  type MemoryRecall,
  type MemoryScope,
  type MemoryTombstone,
  memoryFactInputSchema,
  memoryFactSchema,
  memoryFactTokens,
  memoryPrivacyViolation,
  memoryScopeMatches,
  memoryScopeSchema,
  memoryTerms,
} from '../../contracts/memory.js';

export const MEMORY_DB_FILE = 'memory.sqlite';

const MAX_RECALL_CACHE_ENTRIES = 32;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memory_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS memory_facts (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL CHECK (rev > 0),
  scope_json TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  source_run_id TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  confirmed_at TEXT,
  expires_at TEXT,
  status TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS memory_terms (
  fact_id TEXT NOT NULL REFERENCES memory_facts(id) ON DELETE CASCADE,
  term TEXT NOT NULL,
  PRIMARY KEY (fact_id, term)
) STRICT;

CREATE INDEX IF NOT EXISTS memory_terms_term_idx ON memory_terms (term);

CREATE TABLE IF NOT EXISTS memory_tombstones (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL CHECK (rev > 0),
  deleted_at TEXT NOT NULL
) STRICT;
`;

type Clock = { now(): number };

type FactRow = {
  readonly id: unknown;
  readonly rev: unknown;
  readonly scope_json: unknown;
  readonly kind: unknown;
  readonly text: unknown;
  readonly source_run_id: unknown;
  readonly evidence_hash: unknown;
  readonly confirmed_at: unknown;
  readonly expires_at: unknown;
  readonly status: unknown;
};

type TombstoneRow = {
  readonly id: unknown;
  readonly rev: unknown;
  readonly deleted_at: unknown;
};

type HitRow = {
  readonly fact_id: unknown;
  readonly hits: unknown;
};

type MatchedFact = {
  readonly fact: MemoryFact;
  readonly hits: number;
};

function contractError(detail: string, message: string): CapyAgentError {
  return new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, message, { detail });
}

function parseScope(value: unknown, detail = 'memory_invalid'): MemoryScope {
  const parsed = memoryScopeSchema.safeParse(value);
  if (!parsed.success) throw contractError(detail, 'memory scope is invalid');
  return parsed.data;
}

function canonicalScope(scope: MemoryScope): MemoryScope {
  return {
    ...(scope.userAlias === undefined ? {} : { userAlias: scope.userAlias }),
    workspaceRoots: [...scope.workspaceRoots].sort(),
    appIds: [...scope.appIds].sort(),
    accountAliases: [...scope.accountAliases].sort(),
  };
}

function factContentKey(fact: MemoryFact): string {
  return JSON.stringify({
    scope: canonicalScope(fact.scope),
    kind: fact.kind,
    text: fact.text,
    sourceRunId: fact.sourceRunId,
    evidenceHash: fact.evidenceHash,
    confirmedAt: fact.confirmedAt,
    expiresAt: fact.expiresAt,
    status: fact.status,
  });
}

function normalizeFact(input: MemoryFactInput, now: number): MemoryFact {
  if (input.status === 'suggested') {
    if (input.confirmedAt !== undefined && input.confirmedAt !== null) {
      throw contractError('memory_invalid', 'suggested facts must stay unconfirmed');
    }
  } else if (input.confirmedAt === null) {
    throw contractError('memory_invalid', 'confirmed or paused facts need confirmedAt');
  }

  const confirmedAt =
    input.status === 'suggested' ? null : (input.confirmedAt ?? new Date(now).toISOString());

  let expiresAt: string | null;
  if (input.expiresAt === null) {
    expiresAt = null;
  } else if (input.expiresAt !== undefined) {
    expiresAt = input.expiresAt;
  } else {
    const baseMs = confirmedAt === null ? now : Date.parse(confirmedAt);
    expiresAt = new Date(
      (Number.isFinite(baseMs) ? baseMs : now) + MEMORY_DEFAULT_RETENTION_MS,
    ).toISOString();
  }

  const parsed = memoryFactSchema.safeParse({
    id: input.id,
    rev: input.rev,
    scope: input.scope,
    kind: input.kind,
    text: input.text,
    sourceRunId: input.sourceRunId,
    evidenceHash: input.evidenceHash,
    confirmedAt,
    expiresAt,
    status: input.status,
  });
  if (!parsed.success) throw contractError('memory_invalid', 'memory fact is invalid');
  return parsed.data;
}

function rowToFact(row: FactRow): MemoryFact {
  let scope: unknown;
  try {
    scope = JSON.parse(String(row.scope_json));
  } catch (cause) {
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, 'stored memory scope is corrupt', {
      cause,
    });
  }
  const parsed = memoryFactSchema.safeParse({
    id: String(row.id),
    rev: Number(row.rev),
    scope,
    kind: String(row.kind),
    text: String(row.text),
    sourceRunId: String(row.source_run_id),
    evidenceHash: String(row.evidence_hash),
    confirmedAt:
      row.confirmed_at === null || row.confirmed_at === undefined ? null : String(row.confirmed_at),
    expiresAt:
      row.expires_at === null || row.expires_at === undefined ? null : String(row.expires_at),
    status: String(row.status),
  });
  if (!parsed.success) {
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, 'stored memory fact is invalid', {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function rowToTombstone(row: TombstoneRow): MemoryTombstone {
  return {
    id: String(row.id),
    rev: Number(row.rev),
    deletedAt: String(row.deleted_at),
  };
}

/**
 * Local SQLite store for scoped factual memory (T17).
 *
 * Every write is a single transaction with optimistic revision checks. Recall
 * hard-filters scope/status/expiry before ranking by explicit term hits,
 * confirmation time and stable id, then enforces the three-fact / 512-token
 * cap. Deletion removes fact text and term index rows, leaves a tombstone and
 * vacuums the file so deleted text is not left on disk.
 */
export class MemoryStore {
  private readonly db: DatabaseSync;
  private readonly clock: Clock;
  private readonly recallCache = new Map<string, MemoryRecall>();
  private closed = false;

  constructor(root: string, options: { readonly clock?: Clock } = {}) {
    this.clock = options.clock ?? { now: () => Date.now() };
    mkdirSync(root, { recursive: true });
    const db = new DatabaseSync(path.join(root, MEMORY_DB_FILE));
    this.db = db;
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        PRAGMA journal_mode = DELETE;
        PRAGMA busy_timeout = 5000;
      `);
      const metaTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'")
        .get();
      if (metaTable !== undefined) {
        const versionRow = db
          .prepare("SELECT value FROM memory_meta WHERE key = 'schemaVersion'")
          .get() as { readonly value?: unknown } | undefined;
        if (
          versionRow === undefined ||
          String(versionRow.value) !== String(MEMORY_SCHEMA_VERSION)
        ) {
          throw new CapyAgentError(
            ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
            `unsupported memory schema version: ${
              versionRow === undefined ? 'missing' : String(versionRow.value)
            }`,
          );
        }
      }
      db.exec(SCHEMA_SQL);
      db.prepare("INSERT OR IGNORE INTO memory_meta (key, value) VALUES ('schemaVersion', ?)").run(
        String(MEMORY_SCHEMA_VERSION),
      );
    } catch (error) {
      try {
        db.close();
      } catch {
        // Closing a failed handle is best effort.
      }
      throw error;
    }
  }

  remember(input: MemoryFactInput, expectedRev: number): MemoryFact {
    this.assertOpen();
    if (!Number.isInteger(expectedRev) || expectedRev < 0) {
      throw contractError('memory_invalid', 'expected revision must be a non-negative integer');
    }
    const parsedInput = memoryFactInputSchema.safeParse(input);
    if (!parsedInput.success) throw contractError('memory_invalid', 'memory fact input is invalid');
    const privacy = memoryPrivacyViolation(parsedInput.data.text);
    if (privacy !== undefined) {
      throw contractError('memory_privacy', `memory text may not contain ${privacy.reason} data`);
    }
    const fact = normalizeFact(parsedInput.data, this.clock.now());

    const saved = this.transaction(() => {
      const tombstone = this.getTombstone(fact.id);
      if (tombstone !== undefined) {
        throw contractError('memory_tombstoned', `memory fact ${fact.id} was deleted`);
      }
      const existing = this.getFact(fact.id);
      if (existing === undefined) {
        if (expectedRev !== 0) {
          throw contractError('memory_rev_conflict', `memory fact ${fact.id} does not exist`);
        }
        if (fact.rev !== 1) {
          throw contractError('memory_rev_invalid', 'a new memory fact starts at revision 1');
        }
        this.insertFact(fact);
        return fact;
      }
      if (existing.rev !== expectedRev) {
        throw contractError('memory_rev_conflict', `memory fact ${fact.id} revision conflict`);
      }
      if (fact.rev !== expectedRev + 1) {
        throw contractError('memory_rev_invalid', 'revision must advance by exactly one');
      }
      if (factContentKey(existing) === factContentKey(fact)) {
        throw contractError('memory_rev_invalid', 'a revision must change the memory fact');
      }
      this.updateFact(fact);
      return fact;
    });
    this.recallCache.clear();
    return saved;
  }

  recall(scope: MemoryScope, query: string, limit = MEMORY_MAX_RECALL): MemoryRecall {
    this.assertOpen();
    const callerScope = parseScope(scope);
    if (typeof query !== 'string')
      throw contractError('memory_invalid', 'memory query must be a string');
    if (typeof limit !== 'number' || !Number.isFinite(limit)) {
      throw contractError('memory_invalid', 'memory recall limit must be finite');
    }
    const normalizedLimit = Math.max(0, Math.min(MEMORY_MAX_RECALL, Math.trunc(limit)));
    const now = this.clock.now();
    const queryTerms = memoryTerms(query);
    const cacheKey = JSON.stringify({
      scope: canonicalScope(callerScope),
      terms: queryTerms,
      limit: normalizedLimit,
      now,
    });
    const cached = this.recallCache.get(cacheKey);
    if (cached !== undefined) return structuredClone(cached);

    const rows = this.db
      .prepare(
        `SELECT id, rev, scope_json, kind, text, source_run_id, evidence_hash,
                confirmed_at, expires_at, status
         FROM memory_facts
         WHERE status = 'confirmed'
         ORDER BY id ASC`,
      )
      .all() as unknown as readonly FactRow[];

    const candidates: MemoryFact[] = [];
    for (const row of rows) {
      const fact = rowToFact(row);
      if (!memoryScopeMatches(fact.scope, callerScope)) continue;
      if (fact.expiresAt !== null) {
        const expiresMs = Date.parse(fact.expiresAt);
        if (!(expiresMs > now)) continue;
      }
      candidates.push(fact);
    }
    const considered = candidates.length;

    let matched: MatchedFact[] = [];
    if (queryTerms.length > 0 && candidates.length > 0) {
      const placeholders = queryTerms.map(() => '?').join(', ');
      const hitRows = this.db
        .prepare(
          `SELECT fact_id, COUNT(*) AS hits
           FROM memory_terms
           WHERE term IN (${placeholders})
           GROUP BY fact_id`,
        )
        .all(...queryTerms) as unknown as readonly HitRow[];
      const hitsById = new Map<string, number>();
      for (const row of hitRows) {
        hitsById.set(String(row.fact_id), Number(row.hits));
      }
      matched = candidates
        .map((fact) => ({ fact, hits: hitsById.get(fact.id) ?? 0 }))
        .filter((entry) => entry.hits === queryTerms.length);
      matched.sort((left, right) => {
        if (right.hits !== left.hits) return right.hits - left.hits;
        const leftConfirmed =
          left.fact.confirmedAt === null ? 0 : Date.parse(left.fact.confirmedAt);
        const rightConfirmed =
          right.fact.confirmedAt === null ? 0 : Date.parse(right.fact.confirmedAt);
        if (rightConfirmed !== leftConfirmed) return rightConfirmed - leftConfirmed;
        if (left.fact.id < right.fact.id) return -1;
        if (left.fact.id > right.fact.id) return 1;
        return 0;
      });
    }

    const facts: MemoryFact[] = [];
    let tokens = 0;
    for (const entry of matched) {
      if (facts.length >= normalizedLimit) break;
      const cost = memoryFactTokens(entry.fact);
      if (tokens + cost > MEMORY_MAX_RECALL_TOKENS) continue;
      facts.push(entry.fact);
      tokens += cost;
    }
    const recall: MemoryRecall = {
      facts,
      hits: facts.length,
      tokens,
      maxTokens: MEMORY_MAX_RECALL_TOKENS,
      limit: normalizedLimit,
      truncated: considered > facts.length,
      considered,
    };
    if (this.recallCache.size >= MAX_RECALL_CACHE_ENTRIES) {
      const oldest = this.recallCache.keys().next().value;
      if (oldest !== undefined) this.recallCache.delete(oldest);
    }
    this.recallCache.set(cacheKey, structuredClone(recall));
    return recall;
  }

  forget(id: string, expectedRev: number): MemoryTombstone {
    this.assertOpen();
    if (!Number.isInteger(expectedRev) || expectedRev < 0) {
      throw contractError('memory_invalid', 'expected revision must be a non-negative integer');
    }
    if (typeof id !== 'string' || id.length === 0) {
      throw contractError('memory_invalid', 'memory fact id must be non-empty');
    }
    const deletedAt = new Date(this.clock.now()).toISOString();

    const tombstone = this.transaction(() => {
      const existingTombstone = this.getTombstone(id);
      if (existingTombstone !== undefined) {
        if (existingTombstone.rev !== expectedRev) {
          throw contractError(
            'memory_rev_conflict',
            `memory fact ${id} tombstone revision conflict`,
          );
        }
        return existingTombstone;
      }
      const existing = this.getFact(id);
      if (existing === undefined) {
        throw contractError('memory_not_found', `memory fact ${id} was not found`);
      }
      if (existing.rev !== expectedRev) {
        throw contractError('memory_rev_conflict', `memory fact ${id} revision conflict`);
      }
      this.db.prepare('DELETE FROM memory_terms WHERE fact_id = ?').run(id);
      this.db.prepare('DELETE FROM memory_facts WHERE id = ?').run(id);
      const result: MemoryTombstone = { id, rev: existing.rev, deletedAt };
      this.db
        .prepare('INSERT INTO memory_tombstones (id, rev, deleted_at) VALUES (?, ?, ?)')
        .run(result.id, result.rev, result.deletedAt);
      return result;
    });
    this.recallCache.clear();
    try {
      this.db.exec('VACUUM');
    } catch {
      // secure_delete already overwrote deleted cells; VACUUM is extra hygiene.
    }
    return tombstone;
  }

  list(scope?: MemoryScope): MemoryFact[] {
    this.assertOpen();
    const filter = scope === undefined ? undefined : parseScope(scope);
    const rows = this.db
      .prepare(
        `SELECT id, rev, scope_json, kind, text, source_run_id, evidence_hash,
                confirmed_at, expires_at, status
         FROM memory_facts
         ORDER BY id ASC`,
      )
      .all() as unknown as readonly FactRow[];
    const facts = rows.map(rowToFact);
    return filter === undefined
      ? facts
      : facts.filter((fact) => memoryScopeMatches(fact.scope, filter));
  }

  tombstones(): MemoryTombstone[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT id, rev, deleted_at FROM memory_tombstones ORDER BY id ASC')
      .all() as unknown as readonly TombstoneRow[];
    return rows.map(rowToTombstone);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.recallCache.clear();
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) throw contractError('memory_closed', 'memory store is closed');
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
  }

  private getFact(id: string): MemoryFact | undefined {
    const row = this.db
      .prepare(
        `SELECT id, rev, scope_json, kind, text, source_run_id, evidence_hash,
                confirmed_at, expires_at, status
         FROM memory_facts
         WHERE id = ?`,
      )
      .get(id) as unknown as FactRow | undefined;
    return row === undefined ? undefined : rowToFact(row);
  }

  private getTombstone(id: string): MemoryTombstone | undefined {
    const row = this.db
      .prepare('SELECT id, rev, deleted_at FROM memory_tombstones WHERE id = ?')
      .get(id) as unknown as TombstoneRow | undefined;
    return row === undefined ? undefined : rowToTombstone(row);
  }

  private insertFact(fact: MemoryFact): void {
    this.db
      .prepare(
        `INSERT INTO memory_facts
           (id, rev, scope_json, kind, text, source_run_id, evidence_hash,
            confirmed_at, expires_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fact.id,
        fact.rev,
        JSON.stringify(fact.scope),
        fact.kind,
        fact.text,
        fact.sourceRunId,
        fact.evidenceHash,
        fact.confirmedAt,
        fact.expiresAt,
        fact.status,
      );
    this.replaceTerms(fact);
  }

  private updateFact(fact: MemoryFact): void {
    this.db
      .prepare(
        `UPDATE memory_facts
         SET rev = ?, scope_json = ?, kind = ?, text = ?, source_run_id = ?,
             evidence_hash = ?, confirmed_at = ?, expires_at = ?, status = ?
         WHERE id = ?`,
      )
      .run(
        fact.rev,
        JSON.stringify(fact.scope),
        fact.kind,
        fact.text,
        fact.sourceRunId,
        fact.evidenceHash,
        fact.confirmedAt,
        fact.expiresAt,
        fact.status,
        fact.id,
      );
    this.replaceTerms(fact);
  }

  private replaceTerms(fact: MemoryFact): void {
    this.db.prepare('DELETE FROM memory_terms WHERE fact_id = ?').run(fact.id);
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO memory_terms (fact_id, term) VALUES (?, ?)',
    );
    for (const term of memoryTerms(fact.text)) {
      insert.run(fact.id, term);
    }
  }
}
