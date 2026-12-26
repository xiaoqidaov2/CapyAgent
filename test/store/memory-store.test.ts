import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  MEMORY_DEFAULT_RETENTION_MS,
  MEMORY_MAX_RECALL,
  MEMORY_MAX_RECALL_TOKENS,
  type MemoryFact,
  type MemoryFactInput,
  type MemoryScope,
  memoryFactTokens,
  memoryPrivacyViolation,
  memoryScopeMatches,
} from '../../src/contracts/memory.js';
import { MEMORY_DB_FILE, MemoryStore } from '../../src/core/store/memory-store.js';
import { closeBeforeCleanup, tempRoot as makeTempRoot } from '../support/temp-root.js';

/**
 * T17 scoped factual memory store: local SQLite transactions, optimistic
 * revision checks, hard scope/status/expiry filtering, term/recency/stable-ID
 * ranking, token caps, deletion tombstones and privacy refusal.
 */

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const HASH = 'a'.repeat(64);

function tempRoot(t: TestContext): Promise<string> {
  return makeTempRoot(t, 'capyagent-memory-');
}

function mutableClock(start = NOW): { now(): number; set(ms: number): void } {
  let current = start;
  return {
    now: () => current,
    set: (ms: number) => {
      current = ms;
    },
  };
}

function scope(overrides: Partial<MemoryScope> = {}): MemoryScope {
  return {
    userAlias: 'alice',
    workspaceRoots: ['C:/work/project-a'],
    appIds: ['app.game'],
    accountAliases: ['acct.main'],
    ...overrides,
  };
}

function factInput(overrides: Partial<MemoryFactInput> = {}): MemoryFactInput {
  return {
    id: 'fact-1',
    rev: 1,
    scope: scope(),
    kind: 'preference',
    text: 'Prefer dark theme in the settings panel',
    sourceRunId: 'run-001',
    evidenceHash: HASH,
    confirmedAt: new Date(NOW).toISOString(),
    status: 'confirmed',
    ...overrides,
  };
}

function withoutConfirmedAt(input: MemoryFactInput): MemoryFactInput {
  const { confirmedAt: _confirmedAt, ...rest } = input;
  return rest;
}

function assertContractError(fn: () => unknown, detail?: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.equal(error instanceof CapyAgentError, true);
    const contract = error as CapyAgentError;
    assert.equal(contract.code, ERROR.CONTRACT_PARAM_INVALID);
    if (detail !== undefined) assert.equal(contract.detail, detail);
    return true;
  });
}

test('remember/recall round-trips a scoped fact and applies the default 30-day retention', async (t) => {
  const root = await tempRoot(t);
  const clock = mutableClock();
  const store = new MemoryStore(root, { clock });
  closeBeforeCleanup(root, () => store.close());

  const saved = store.remember(withoutConfirmedAt(factInput()), 0);
  assert.equal(saved.rev, 1);
  assert.equal(saved.status, 'confirmed');
  assert.equal(saved.confirmedAt, new Date(NOW).toISOString());
  assert.equal(
    saved.expiresAt,
    new Date(NOW + MEMORY_DEFAULT_RETENTION_MS).toISOString(),
    'omitted expiry defaults to 30 days after confirmation',
  );
  assert.equal(saved.scope.userAlias, 'alice');

  const recall = store.recall(scope(), 'dark theme', 5);
  assert.equal(recall.hits, 1);
  assert.equal(recall.facts[0]?.id, 'fact-1');
  assert.equal(recall.facts[0]?.sourceRunId, 'run-001');
  assert.equal(recall.facts[0]?.evidenceHash, HASH);
  assert.equal(recall.considered, 1);
  assert.equal(recall.limit, MEMORY_MAX_RECALL, 'limit is clamped to the hard maximum of three');
  assert.equal(recall.maxTokens, MEMORY_MAX_RECALL_TOKENS);
  assert.ok(recall.tokens > 0 && recall.tokens <= MEMORY_MAX_RECALL_TOKENS);
  assert.equal(recall.truncated, false);

  assert.equal(store.list().length, 1);
  assert.equal(store.list(scope())[0]?.id, 'fact-1');
});

test('scope filtering is hard: wrong user, workspace, app or account yields zero hits', async (t) => {
  const root = await tempRoot(t);
  const store = new MemoryStore(root, { clock: mutableClock() });
  closeBeforeCleanup(root, () => store.close());

  store.remember(factInput(), 0);

  assert.equal(store.recall(scope(), 'dark theme', 3).hits, 1);
  assert.equal(store.recall(scope({ userAlias: 'bob' }), 'dark theme', 3).hits, 0);
  assert.equal(
    store.recall(scope({ workspaceRoots: ['C:/work/project-b'] }), 'dark theme', 3).hits,
    0,
  );
  assert.equal(store.recall(scope({ workspaceRoots: [] }), 'dark theme', 3).hits, 0);
  assert.equal(store.recall(scope({ appIds: ['app.other'] }), 'dark theme', 3).hits, 0);
  assert.equal(store.recall(scope({ appIds: [] }), 'dark theme', 3).hits, 0);
  assert.equal(store.recall(scope({ accountAliases: ['acct.alt'] }), 'dark theme', 3).hits, 0);
  assert.equal(store.recall(scope({ accountAliases: [] }), 'dark theme', 3).hits, 0);

  // A fact that is not bound to any account/workspace/app is user-wide, not global.
  store.remember(
    factInput({
      id: 'fact-wide',
      text: 'Prefer compact toolbars',
      scope: { userAlias: 'alice', workspaceRoots: [], appIds: [], accountAliases: [] },
    }),
    0,
  );
  assert.equal(
    store.recall(
      scope({ workspaceRoots: [], appIds: [], accountAliases: [] }),
      'compact toolbars',
      3,
    ).hits,
    1,
  );
  assert.equal(store.recall(scope({ userAlias: 'bob' }), 'compact toolbars', 3).hits, 0);
  assert.equal(memoryScopeMatches(scope(), scope({ userAlias: 'bob' })), false);
});

test('ranking uses explicit term hits, then confirmation time, then stable id; max three facts', async (t) => {
  const root = await tempRoot(t);
  const store = new MemoryStore(root, { clock: mutableClock() });
  closeBeforeCleanup(root, () => store.close());

  const seed = (id: string, text: string, at: string, rev = 1): void => {
    store.remember(factInput({ id, rev, text, confirmedAt: at }), rev - 1);
  };
  seed('fact-a', 'alpha beta gamma', '2026-12-10T10:00:00.000Z');
  seed('fact-b', 'alpha beta', '2026-12-10T11:00:00.000Z');
  seed('fact-c', 'alpha', '2026-12-10T12:00:00.000Z');
  seed('fact-d', 'beta', '2026-12-10T13:00:00.000Z');
  seed('fact-e', 'alpha beta', '2026-12-10T11:00:00.000Z');

  const recall = store.recall(scope(), 'alpha beta', 10);
  assert.equal(recall.hits, 3);
  assert.equal(recall.limit, 3);
  assert.equal(recall.considered, 5);
  assert.equal(recall.truncated, true);
  assert.deepEqual(
    recall.facts.map((fact) => fact.id),
    ['fact-b', 'fact-e', 'fact-a'],
    'two-hit facts first (newest confirmation, then id), then the next best one-hit fact',
  );

  const single = store.recall(scope(), 'gamma', 3);
  assert.equal(single.hits, 1);
  assert.equal(single.facts[0]?.id, 'fact-a');

  assert.equal(store.recall(scope(), 'unrelated-term', 3).hits, 0);
});

test('recall caps facts at 512 tokens and truncates/skips oversized candidates', async (t) => {
  const root = await tempRoot(t);
  const store = new MemoryStore(root, { clock: mutableClock() });
  closeBeforeCleanup(root, () => store.close());

  const longText = (label: string, repeats: number): string =>
    `${label} ${'alpha '.repeat(repeats)}`.trim();
  store.remember(factInput({ id: 'fact-1', text: longText('one', 160) }), 0);
  store.remember(factInput({ id: 'fact-2', text: longText('two', 160) }), 0);
  store.remember(factInput({ id: 'fact-3', text: longText('three', 160) }), 0);

  const recall = store.recall(scope(), 'alpha', 3);
  assert.ok(recall.hits >= 1 && recall.hits <= 3);
  assert.ok(
    recall.tokens <= MEMORY_MAX_RECALL_TOKENS,
    `recall used ${recall.tokens} tokens, cap is ${MEMORY_MAX_RECALL_TOKENS}`,
  );
  assert.equal(
    recall.tokens,
    recall.facts.reduce((sum, fact) => sum + memoryFactTokens(fact), 0),
  );
  assert.equal(
    recall.truncated,
    true,
    'remaining candidates are dropped or truncated by the token cap',
  );

  const singleHuge = store.recall(scope(), 'three', 3);
  assert.ok(singleHuge.tokens <= MEMORY_MAX_RECALL_TOKENS);
});

test('suggested facts stay unconfirmed and are never recalled until confirmed; paused facts are not recalled', async (t) => {
  const root = await tempRoot(t);
  const store = new MemoryStore(root, { clock: mutableClock() });
  closeBeforeCleanup(root, () => store.close());

  const suggested = store.remember(
    factInput({
      id: 'fact-suggested',
      text: 'Maybe the user likes green buttons',
      status: 'suggested',
      confirmedAt: null,
    }),
    0,
  );
  assert.equal(suggested.confirmedAt, null);
  assert.equal(store.recall(scope(), 'green buttons', 3).hits, 0);
  assert.equal(store.list().length, 1, 'suggestions stay visible for user review');

  const confirmed = store.remember(
    factInput({
      id: 'fact-suggested',
      rev: 2,
      text: 'Maybe the user likes green buttons',
      status: 'confirmed',
    }),
    1,
  );
  assert.equal(confirmed.rev, 2);
  assert.equal(confirmed.confirmedAt, new Date(NOW).toISOString());
  assert.equal(store.recall(scope(), 'green buttons', 3).hits, 1);

  const paused = store.remember(
    factInput({
      id: 'fact-suggested',
      rev: 3,
      text: confirmed.text,
      status: 'paused',
      confirmedAt: confirmed.confirmedAt,
      expiresAt: confirmed.expiresAt,
    }),
    2,
  );
  assert.equal(paused.status, 'paused');
  assert.equal(store.recall(scope(), 'green buttons', 3).hits, 0);
  assert.equal(store.list().length, 1, 'paused facts remain visible for the user');

  store.remember(
    factInput({
      id: 'fact-suggested',
      rev: 4,
      text: paused.text,
      status: 'confirmed',
      confirmedAt: paused.confirmedAt,
      expiresAt: paused.expiresAt,
    }),
    3,
  );
  assert.equal(store.recall(scope(), 'green buttons', 3).hits, 1);
});

test('expiry is enforced; explicit null expiry means long-term retention until deleted', async (t) => {
  const root = await tempRoot(t);
  const clock = mutableClock();
  const store = new MemoryStore(root, { clock });
  closeBeforeCleanup(root, () => store.close());

  store.remember(factInput({ id: 'fact-default', text: 'Prefer dark theme' }), 0);
  store.remember(
    factInput({ id: 'fact-forever', text: 'Prefer dark theme forever', expiresAt: null }),
    0,
  );

  assert.equal(store.recall(scope(), 'dark theme', 3).hits, 2);
  clock.set(NOW + MEMORY_DEFAULT_RETENTION_MS);
  const expired = store.recall(scope(), 'dark theme', 3);
  assert.equal(expired.hits, 1);
  assert.equal(expired.facts[0]?.id, 'fact-forever');

  clock.set(NOW + 365 * 24 * 60 * 60 * 1000);
  const still = store.recall(scope(), 'dark theme', 3);
  assert.equal(still.hits, 1);
  assert.equal(still.facts[0]?.id, 'fact-forever');
  assert.equal(store.list().length, 2, 'expired facts remain visible until the user deletes them');
});

test('correction updates text and index at the same id and invalidates the recall cache', async (t) => {
  const root = await tempRoot(t);
  const store = new MemoryStore(root, { clock: mutableClock() });
  closeBeforeCleanup(root, () => store.close());

  const first = store.remember(factInput({ id: 'fact-correct', text: 'Prefer dark theme' }), 0);
  assert.equal(store.recall(scope(), 'dark', 3).hits, 1);

  const second = store.remember(
    factInput({
      id: 'fact-correct',
      rev: 2,
      text: 'Prefer light theme',
      confirmedAt: first.confirmedAt,
      expiresAt: first.expiresAt,
    }),
    1,
  );
  assert.equal(second.rev, 2);
  assert.equal(store.recall(scope(), 'dark', 3).hits, 0, 'the old term is gone from the index');
  const corrected = store.recall(scope(), 'light', 3);
  assert.equal(corrected.hits, 1);
  assert.equal(corrected.facts[0]?.text, 'Prefer light theme');
  assert.equal(store.list().length, 1, 'correction replaces the old version');
});

test('optimistic revision checks reject stale writes and mismatched revisions', async (t) => {
  const root = await tempRoot(t);
  const store = new MemoryStore(root, { clock: mutableClock() });
  closeBeforeCleanup(root, () => store.close());

  store.remember(factInput(), 0);
  assertContractError(() => store.remember(factInput({ rev: 2 }), 0), 'memory_rev_conflict');
  assertContractError(() => store.remember(factInput({ rev: 3 }), 1), 'memory_rev_invalid');
  assertContractError(() => store.remember(factInput({ rev: 1 }), 0), 'memory_rev_conflict');
  assertContractError(() => store.remember(factInput({ rev: 2 }), 1), 'memory_rev_invalid');
  assertContractError(() => store.remember(factInput({ rev: 1 }), -1), 'memory_invalid');
  assertContractError(() => store.forget('missing', 0), 'memory_not_found');

  store.remember(factInput({ rev: 2, text: 'Prefer light theme' }), 1);
  assertContractError(() => store.forget('fact-1', 1), 'memory_rev_conflict');
});

test('forget deletes text and index, writes a tombstone and blocks backup reimport', async (t) => {
  const root = await tempRoot(t);
  const store = new MemoryStore(root, { clock: mutableClock() });
  closeBeforeCleanup(root, () => store.close());

  const secretPhrase = 'prefer unique-memory-phrase-xyz';
  store.remember(factInput({ id: 'fact-delete', text: secretPhrase }), 0);
  assert.equal(store.recall(scope(), 'unique memory phrase', 3).hits, 1);

  const tombstone = store.forget('fact-delete', 1);
  assert.equal(tombstone.id, 'fact-delete');
  assert.equal(tombstone.rev, 1);
  assert.equal(tombstone.deletedAt, new Date(NOW).toISOString());
  assert.equal(store.recall(scope(), 'unique memory phrase', 3).hits, 0);
  assert.equal(store.list().length, 0);
  assert.equal(store.tombstones().length, 1);

  // A backup that still contains the old fact cannot resurrect it.
  assertContractError(
    () => store.remember(factInput({ id: 'fact-delete', rev: 1 }), 0),
    'memory_tombstoned',
  );
  assertContractError(
    () => store.remember(factInput({ id: 'fact-delete', rev: 2 }), 1),
    'memory_tombstoned',
  );

  // Idempotent repeat with the same expected revision returns the same tombstone.
  assert.deepEqual(store.forget('fact-delete', 1), tombstone);
  assertContractError(() => store.forget('fact-delete', 2), 'memory_rev_conflict');

  store.close();
  const raw = new DatabaseSync(path.join(root, MEMORY_DB_FILE));
  const facts = raw.prepare('SELECT COUNT(*) AS n FROM memory_facts').get() as { n: number };
  const terms = raw.prepare('SELECT COUNT(*) AS n FROM memory_terms').get() as { n: number };
  const tombstones = raw.prepare('SELECT COUNT(*) AS n FROM memory_tombstones').get() as {
    n: number;
  };
  raw.close();
  assert.equal(facts.n, 0);
  assert.equal(terms.n, 0);
  assert.equal(tombstones.n, 1);

  const bytes = await readFile(path.join(root, MEMORY_DB_FILE));
  assert.equal(
    bytes.includes(Buffer.from(secretPhrase)),
    false,
    'deleted text is not left on disk',
  );
});

test('privacy and contract validation refuse credentials, screenshots, private data and model guesses', async (t) => {
  const root = await tempRoot(t);
  const store = new MemoryStore(root, { clock: mutableClock() });
  closeBeforeCleanup(root, () => store.close());

  const forbidden = [
    'my key is sk-abcdefgh12345678',
    'Authorization: Bearer abcdefghijklmnop',
    'api_key=super-secret-value',
    'data:image/png;base64,AAAA',
    'C:/Users/alice/Desktop/shot.png',
    'screenshot.png',
    'contact alice@example.com',
    'card 4111 1111 1111 1111',
  ];
  for (const [index, text] of forbidden.entries()) {
    assert.notEqual(memoryPrivacyViolation(text), undefined, `expected refusal for ${text}`);
    assertContractError(
      () => store.remember(factInput({ id: `bad-${index}`, text }), 0),
      'memory_privacy',
    );
  }
  assert.equal(store.list().length, 0, 'refused facts are never persisted');

  assertContractError(
    () =>
      store.remember(
        factInput({
          id: 'bad-suggested',
          status: 'suggested',
          confirmedAt: new Date(NOW).toISOString(),
        }),
        0,
      ),
    'memory_invalid',
  );
  assertContractError(
    () =>
      store.remember(factInput({ id: 'bad-confirmed', status: 'confirmed', confirmedAt: null }), 0),
    'memory_invalid',
  );
  assertContractError(
    () =>
      store.remember(
        { ...factInput({ id: 'bad-extra' }), effects: ['shell'] } as unknown as MemoryFactInput,
        0,
      ),
    'memory_invalid',
  );
  assertContractError(
    () =>
      store.remember(
        { ...factInput({ id: 'bad-hash' }), evidenceHash: 'short' } as unknown as MemoryFactInput,
        0,
      ),
    'memory_invalid',
  );
});

test('facts and tombstones persist across store reopen and unsupported schema versions fail closed', async (t) => {
  const root = await tempRoot(t);
  const clock = mutableClock();
  const first = new MemoryStore(root, { clock });
  const saved: MemoryFact = first.remember(factInput(), 0);
  first.remember(factInput({ id: 'fact-gone', text: 'Temporary fact' }), 0);
  first.forget('fact-gone', 1);
  first.close();

  const second = new MemoryStore(root, { clock });
  closeBeforeCleanup(root, () => second.close());
  const recall = second.recall(scope(), 'dark theme', 3);
  assert.equal(recall.hits, 1);
  assert.deepEqual(recall.facts[0], saved);
  assertContractError(
    () => second.remember(factInput({ id: 'fact-gone', text: 'Temporary fact' }), 0),
    'memory_tombstoned',
  );

  const otherRoot = await tempRoot(t);
  const raw = new DatabaseSync(path.join(otherRoot, MEMORY_DB_FILE));
  raw.exec(
    "CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT; INSERT INTO memory_meta VALUES ('schemaVersion', '2');",
  );
  raw.close();
  assert.throws(
    () => new MemoryStore(otherRoot, { clock }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
  );
});
