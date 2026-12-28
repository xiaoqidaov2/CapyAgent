import { z } from 'zod';
import { contentHashSchema } from './common.js';
import type { Scope } from './execution.js';
import { estimateTextTokens } from './tokens.js';

/**
 * Scoped factual memory contract (0.2.0, T17).
 *
 * A remembered fact is evidence-backed, user-visible and scoped to the user,
 * project workspace, app and account it was confirmed in. Memory is advisory
 * context only: `MemoryScope` deliberately carries no effects or network
 * origins, so a remembered instruction can never widen a run's T01 `Scope` or
 * grant an approval.
 */

export const MEMORY_SCHEMA_VERSION = 1;
export const MEMORY_DEFAULT_RETENTION_DAYS = 30;
export const MEMORY_DEFAULT_RETENTION_MS = MEMORY_DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
/** Hard recall cap: at most three facts and 512 estimated tokens per decision. */
export const MEMORY_MAX_RECALL = 3;
export const MEMORY_MAX_RECALL_TOKENS = 512;
export const MEMORY_MAX_TEXT_CHARS = 4000;

export const MEMORY_KINDS = ['preference', 'procedure', 'lesson'] as const;
export const memoryKindSchema = z.enum(MEMORY_KINDS);
export type MemoryKind = z.infer<typeof memoryKindSchema>;

/** `suggested` is an automatic, unconfirmed proposal; it is never recalled. */
export const MEMORY_STATUSES = ['suggested', 'confirmed', 'paused'] as const;
export const memoryStatusSchema = z.enum(MEMORY_STATUSES);
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;

/**
 * Scope a fact can be recalled under. Empty arrays mean "not bound to that
 * dimension" (e.g. a user-wide preference), not "all accounts": a fact bound to
 * account A is only recalled when the caller's scope includes account A.
 */
export const memoryScopeSchema = z.strictObject({
  /** Local user alias; absent means not user-bound. */
  userAlias: z.string().min(1).optional(),
  /** Project/workspace roots; every stored root must be in the caller's scope. */
  workspaceRoots: z.array(z.string().min(1)),
  /** App identifiers; every stored app must be in the caller's scope. */
  appIds: z.array(z.string().min(1)),
  /** Account aliases; every stored alias must be in the caller's scope. */
  accountAliases: z.array(z.string().min(1)),
});
export type MemoryScope = z.infer<typeof memoryScopeSchema>;

/** Project a run's authorized T01 `Scope` onto memory identity dimensions only. */
export function memoryScopeFromScope(scope: Scope, userAlias?: string): MemoryScope {
  return {
    ...(userAlias === undefined ? {} : { userAlias }),
    workspaceRoots: [...scope.workspaceRoots],
    appIds: [...scope.appIds],
    accountAliases: [...scope.accountAliases],
  };
}

/**
 * Hard scope filter: every dimension a fact is bound to must be present in the
 * caller's current scope. Runs before any term/recency ranking.
 */
export function memoryScopeMatches(factScope: MemoryScope, callerScope: MemoryScope): boolean {
  if (factScope.userAlias !== undefined && factScope.userAlias !== callerScope.userAlias) {
    return false;
  }
  if (!containsAll(callerScope.workspaceRoots, factScope.workspaceRoots)) return false;
  if (!containsAll(callerScope.appIds, factScope.appIds)) return false;
  if (!containsAll(callerScope.accountAliases, factScope.accountAliases)) return false;
  return true;
}

function containsAll(haystack: readonly string[], needles: readonly string[]): boolean {
  if (needles.length === 0) return true;
  const set = new Set(haystack);
  return needles.every((needle) => set.has(needle));
}

export const memoryFactSchema = z
  .strictObject({
    id: z.string().min(1),
    rev: z.number().int().positive(),
    scope: memoryScopeSchema,
    kind: memoryKindSchema,
    text: z.string().min(1).max(MEMORY_MAX_TEXT_CHARS),
    sourceRunId: z.string().min(1),
    evidenceHash: contentHashSchema,
    confirmedAt: z.iso.datetime().nullable(),
    expiresAt: z.iso.datetime().nullable(),
    status: memoryStatusSchema,
  })
  .refine(
    (fact) => (fact.status === 'suggested' ? fact.confirmedAt === null : fact.confirmedAt !== null),
    {
      message: 'suggested facts stay unconfirmed; confirmed or paused facts need confirmedAt',
      path: ['confirmedAt'],
    },
  );
export type MemoryFact = z.infer<typeof memoryFactSchema>;

/** Write/import shape: `confirmedAt` and `expiresAt` may be omitted for defaults. */
export const memoryFactInputSchema = z.strictObject({
  id: z.string().min(1),
  rev: z.number().int().positive(),
  scope: memoryScopeSchema,
  kind: memoryKindSchema,
  text: z.string().min(1).max(MEMORY_MAX_TEXT_CHARS),
  sourceRunId: z.string().min(1),
  evidenceHash: contentHashSchema,
  confirmedAt: z.iso.datetime().nullable().optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
  status: memoryStatusSchema,
});
export type MemoryFactInput = z.infer<typeof memoryFactInputSchema>;

export const memoryTombstoneSchema = z.strictObject({
  id: z.string().min(1),
  rev: z.number().int().positive(),
  deletedAt: z.iso.datetime(),
});
export type MemoryTombstone = z.infer<typeof memoryTombstoneSchema>;

export const memoryRecallSchema = z.strictObject({
  facts: z.array(memoryFactSchema).max(MEMORY_MAX_RECALL),
  /** Number of facts returned (`facts.length`). */
  hits: z.number().int().nonnegative(),
  /** Estimated tokens of the returned facts (counted into the T09 ledger layer). */
  tokens: z.number().int().nonnegative(),
  maxTokens: z.number().int().positive(),
  limit: z.number().int().nonnegative(),
  /** True when ranking/limit/token cap dropped or truncated a candidate. */
  truncated: z.boolean(),
  /** Facts that passed scope/status/expiry hard filters before limit and cap. */
  considered: z.number().int().nonnegative(),
});
export type MemoryRecall = z.infer<typeof memoryRecallSchema>;

export const EMPTY_MEMORY_RECALL: MemoryRecall = {
  facts: [],
  hits: 0,
  tokens: 0,
  maxTokens: MEMORY_MAX_RECALL_TOKENS,
  limit: MEMORY_MAX_RECALL,
  truncated: false,
  considered: 0,
};

/**
 * Terms used for explicit term-hit ranking and the local SQLite term index:
 * lowercase ASCII words (length ≥ 2, stopwords removed) plus individual CJK
 * characters. Deterministic and dependency-free; no vector service.
 */
const MEMORY_STOPWORDS: Readonly<Record<string, true>> = {
  a: true,
  an: true,
  the: true,
  and: true,
  or: true,
  of: true,
  to: true,
  in: true,
  on: true,
  for: true,
  with: true,
  is: true,
  are: true,
  was: true,
  were: true,
  be: true,
  it: true,
  this: true,
  that: true,
  at: true,
  by: true,
  from: true,
  as: true,
};

export function memoryTerms(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const terms = new Set<string>();
  for (const match of normalized.matchAll(/[a-z0-9]+/g)) {
    const term = match[0];
    if (term.length >= 2 && MEMORY_STOPWORDS[term] !== true) terms.add(term);
  }
  for (const match of normalized.matchAll(/[\u3400-\u9fff]+/g)) {
    for (const char of match[0]) terms.add(char);
  }
  return [...terms].sort();
}

/** Estimated tokens of one recalled fact line, including its source metadata. */
export function memoryFactTokens(
  fact: Pick<MemoryFact, 'id' | 'kind' | 'text' | 'sourceRunId' | 'confirmedAt'>,
): number {
  return estimateTextTokens(
    JSON.stringify({
      id: fact.id,
      kind: fact.kind,
      text: fact.text,
      sourceRunId: fact.sourceRunId,
      confirmedAt: fact.confirmedAt,
    }),
  );
}

/** Context-layer rendering helper; memory is advice, never a permission grant. */
export function memoryContextLines(recall: MemoryRecall): string[] {
  return recall.facts.map(
    (fact) =>
      `[memory:${fact.kind}] ${fact.text} (source ${fact.sourceRunId}, confirmed ${
        fact.confirmedAt ?? 'unconfirmed'
      })`,
  );
}

/**
 * Patterns that must never be persisted as memory: credentials, embedded or
 * path-referenced screenshots, and obvious personal identifiers. Model guesses
 * are handled by status (`suggested`, unconfirmed) rather than text matching.
 */
const MEMORY_PRIVACY_PATTERNS: readonly { readonly reason: string; readonly pattern: RegExp }[] = [
  {
    reason: 'credential',
    pattern: /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/i,
  },
  {
    reason: 'credential',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  },
  {
    reason: 'credential',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    reason: 'credential',
    pattern:
      /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|credential)\b\s*[:=]/i,
  },
  {
    reason: 'screenshot',
    pattern: /data:image\//i,
  },
  {
    reason: 'screenshot',
    pattern: /(?:^|[\s"'`(])[^\s"'`)]*\.(?:png|jpe?g|webp|bmp)\b/i,
  },
  {
    reason: 'privacy',
    pattern: /[\w.+-]+@[\w-]+\.[A-Za-z]{2,}/,
  },
  {
    reason: 'privacy',
    pattern: /\b\d{3}[- ]\d{2}[- ]\d{4}\b/,
  },
  {
    reason: 'privacy',
    pattern: /\b(?:\d[ -]*?){13,19}\b/,
  },
];

export type MemoryPrivacyViolation = {
  readonly reason: 'credential' | 'screenshot' | 'privacy';
};

/** Return why `text` may not be remembered, or `undefined` when it is safe. */
export function memoryPrivacyViolation(text: string): MemoryPrivacyViolation | undefined {
  for (const { reason, pattern } of MEMORY_PRIVACY_PATTERNS) {
    if (pattern.test(text)) {
      return { reason: reason as MemoryPrivacyViolation['reason'] };
    }
  }
  return undefined;
}
