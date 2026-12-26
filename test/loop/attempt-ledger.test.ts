import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { ExecutionRef } from '../../src/contracts/execution.js';
import type {
  CallOptions,
  ModelPort,
  ModelProfile,
  SummaryOutput,
} from '../../src/contracts/model.js';
import { budgetSnapshotSchema } from '../../src/contracts/run.js';
import {
  AttemptLedger,
  type AttemptOutcome,
  type Ceiling,
  projectBudgetSnapshot,
  setupSessionDir,
} from '../../src/core/loop/attempt-ledger.js';
import { accountAttemptTokens, type UsageInputRelation } from '../../src/core/loop/budget.js';
import { modelTurnSummarizer, reconcileSessionUsage } from '../../src/core/session/history.js';

function makeClock(start = 1_700_000_000_000) {
  let now = start;
  return {
    clock: { now: () => now },
    advance(ms: number) {
      now += ms;
    },
  };
}

function ref(requestId: string, agentId = 'main'): ExecutionRef {
  return { requestId, runId: 'run-1', agentId };
}

function ceilingOf(overrides: Partial<Ceiling> = {}): Ceiling {
  return { maxInputTokens: 200, maxOutputTokens: 100, ...overrides };
}

async function accountTestSummary(opts: CallOptions, outcome: AttemptOutcome): Promise<void> {
  const accounting = opts.accounting;
  if (accounting?.ledger === undefined) return;
  const ceiling =
    typeof accounting.ceiling === 'function'
      ? accounting.ceiling({ inputTokens: 40, rawInputTokens: 40, factor: 1 })
      : accounting.ceiling;
  const attemptId = await accounting.ledger.reserve(accounting.ref, ceiling);
  await accounting.ledger.settle(attemptId, outcome);
}

function outcomeOf(overrides: Partial<AttemptOutcome> = {}): AttemptOutcome {
  return {
    purpose: 'act',
    modelVersion: 'chat-v1',
    providerRequestId: 'provider-request-1',
    status: 'ok',
    usage: {
      inputTokens: 100,
      outputTokens: 10,
      inputRelation: 'exclusive',
    },
    cost: { amount: 0.01, currency: 'USD', source: 'pricing' },
    durationMs: 12,
    ...overrides,
  };
}

async function tempRun(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-attempts-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function readLines(filePath: string): Promise<unknown[]> {
  const text = await readFile(filePath, 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

test('badJsonThenSuccess counts both attempts and inclusive cache input stays 250', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock, runId: 'run-1' });

  const first = await ledger.reserve(ref('req-1'), ceilingOf());
  const afterFirst = await ledger.settle(
    first,
    outcomeOf({
      status: 'parse_failed',
      usage: { inputTokens: 100, outputTokens: 10, inputRelation: 'exclusive' },
      cost: { amount: 0, currency: 'USD', source: 'pricing' },
    }),
  );
  assert.equal(afterFirst.tokensUsed, 110);

  const second = await ledger.reserve(ref('req-2'), ceilingOf());
  const snapshot = await ledger.settle(
    second,
    outcomeOf({
      status: 'ok',
      usage: {
        inputTokens: 120,
        outputTokens: 20,
        cacheReadTokens: 40,
        inputRelation: 'inclusive',
      },
      cost: { amount: 0, currency: 'USD', source: 'pricing' },
    }),
  );

  assert.equal(snapshot.attempts, 2);
  assert.equal(snapshot.tokensUsed, 250);
  assert.deepEqual(snapshot.tokensByCategory, {
    uncachedInputTokens: 180,
    cacheReadTokens: 40,
    cacheWriteTokens: 0,
    outputTokens: 30,
  });
  assert.equal(snapshot.reservedTokens, 0);
  assert.equal(snapshot.pendingReconciliation.length, 0);

  const lines = await readLines(path.join(root, 'attempts.jsonl'));
  assert.equal(lines.length, 4);
  assert.deepEqual(
    lines.map((line) => (line as { type: string }).type),
    ['reserve', 'settle', 'reserve', 'settle'],
  );
  assert.ok(lines.every((line) => (line as { schemaVersion: number }).schemaVersion === 1));

  const budget = JSON.parse(await readFile(path.join(root, 'budget.json'), 'utf8')) as {
    attempts: unknown[];
    totals: { tokensUsed: number; tokensByCategory: Record<string, number> };
    snapshot: { tokensUsed: number };
  };
  assert.equal(budget.attempts.length, 2);
  assert.equal(budget.totals.tokensUsed, 250);
  assert.equal(budget.totals.tokensByCategory.uncachedInputTokens, 180);
  assert.equal(budget.totals.tokensByCategory.cacheReadTokens, 40);
  assert.equal(budget.totals.tokensByCategory.cacheWriteTokens, 0);
  assert.equal(budget.totals.tokensByCategory.outputTokens, 30);
  assert.equal(budget.snapshot.tokensUsed, 250);

  // Recomputing from the four raw category totals matches budget.json exactly.
  const recomputed =
    budget.totals.tokensByCategory.uncachedInputTokens +
    budget.totals.tokensByCategory.cacheReadTokens +
    budget.totals.tokensByCategory.cacheWriteTokens +
    budget.totals.tokensByCategory.outputTokens;
  assert.equal(recomputed, budget.totals.tokensUsed);
});

test('provider-separated cache fields are added once; unknown relation stays unknown', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });

  const separated = await ledger.reserve(ref('req-cache'), ceilingOf());
  const afterSeparated = await ledger.settle(
    separated,
    outcomeOf({
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        inputRelation: 'exclusive',
      },
    }),
  );
  assert.equal(afterSeparated.tokensUsed, 170);
  assert.deepEqual(afterSeparated.tokensByCategory, {
    uncachedInputTokens: 100,
    cacheReadTokens: 40,
    cacheWriteTokens: 10,
    outputTokens: 20,
  });

  const unknown = await ledger.reserve(
    ref('req-unknown'),
    ceilingOf({ maxInputTokens: 60, maxOutputTokens: 40 }),
  );
  const afterUnknown = await ledger.settle(
    unknown,
    outcomeOf({
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40 },
    }),
  );
  assert.equal(afterUnknown.tokensUsed, 170);
  assert.equal(afterUnknown.reservedTokens, 100);
  assert.equal(afterUnknown.unknownTokenAttempts, 1);
  assert.equal(afterUnknown.overdrawn, false);
  assert.ok(afterUnknown.pendingReconciliation.includes(unknown));
  assert.equal(
    accountAttemptTokens({ inputTokens: -1, outputTokens: 1, inputRelation: 'exclusive' }).status,
    'unknown',
  );
});

test('unknown price makes costUsed null while knownSubtotal stays non-zero', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });

  const priced = await ledger.reserve(ref('req-priced'), ceilingOf());
  await ledger.settle(
    priced,
    outcomeOf({
      purpose: 'summarize',
      usage: { inputTokens: 40, outputTokens: 10, inputRelation: 'exclusive' },
      cost: { amount: 0.025, currency: 'USD', source: 'provider' },
    }),
  );
  const unpriced = await ledger.reserve(ref('req-unpriced'), ceilingOf());
  const snapshot = await ledger.settle(
    unpriced,
    outcomeOf({
      purpose: 'history_summary',
      usage: { inputTokens: 30, outputTokens: 5, inputRelation: 'exclusive' },
      cost: null,
    }),
  );

  assert.equal(snapshot.costUsed, null);
  assert.equal(snapshot.knownSubtotal, 0.025);
  assert.equal(snapshot.unknownCostAttempts, 1);
  assert.equal(snapshot.unknownTokenAttempts, 0);
  assert.equal(snapshot.tokensUsed, 85);
  assert.ok(snapshot.pendingReconciliation.includes(unpriced));
  assert.equal(snapshot.reservedTokens, 0);
});

test('estimated cost and unknown outcome remain pending reconciliation', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });

  const estimated = await ledger.reserve(ref('req-estimate'), ceilingOf());
  const afterEstimate = await ledger.settle(
    estimated,
    outcomeOf({
      cost: { amount: 0.02, currency: 'USD', source: 'estimate' },
    }),
  );
  assert.equal(afterEstimate.costUsed, null);
  assert.equal(afterEstimate.knownSubtotal, 0);
  assert.ok(afterEstimate.pendingReconciliation.includes(estimated));

  const unknownStatus = await ledger.reserve(
    ref('req-status-unknown'),
    ceilingOf({ maxInputTokens: 30, maxOutputTokens: 20 }),
  );
  const afterStatus = await ledger.settle(
    unknownStatus,
    outcomeOf({
      status: 'unknown',
      usage: { inputTokens: 1, outputTokens: 1, inputRelation: 'exclusive' },
      cost: { amount: 0.01, currency: 'USD', source: 'pricing' },
    }),
  );
  assert.equal(afterStatus.tokensUsed, 110);
  assert.equal(afterStatus.reservedTokens, 50);
  assert.equal(afterStatus.unknownTokenAttempts, 1);
  assert.equal(afterStatus.unknownCostAttempts, 2);
  assert.ok(afterStatus.pendingReconciliation.includes(unknownStatus));
});

test('settling above a send estimate records the overrun without blocking the next attempt', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });

  const id = await ledger.reserve(
    ref('req-overrun'),
    ceilingOf({ maxInputTokens: 10, maxOutputTokens: 10 }),
  );
  const snapshot = await ledger.settle(
    id,
    outcomeOf({
      usage: { inputTokens: 80, outputTokens: 20, inputRelation: 'exclusive' },
      cost: { amount: 0.05, currency: 'USD', source: 'pricing' },
    }),
  );

  assert.equal(snapshot.tokensUsed, 100);
  assert.equal(snapshot.costUsed, 0.05);
  assert.equal(snapshot.overdrawn, true);
  assert.equal(snapshot.reservedTokens, 0);

  const next = await ledger.reserve(ref('req-next'), ceilingOf());
  const afterNext = await ledger.settle(next, outcomeOf({ cost: null }));
  assert.equal(afterNext.settledAttempts, 2);
  assert.equal(afterNext.tokensUsed, 210);
  assert.equal(afterNext.costUsed, null);
  assert.equal(afterNext.knownSubtotal, 0.05);
  assert.deepEqual(afterNext.pendingReconciliation, [next]);
});

test('concurrent agents both reserve and settle distinct attempts in one root ledger', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const agentA = await AttemptLedger.open({ runDir: root, clock });
  const agentB = await AttemptLedger.open({ runDir: root, clock });

  const [first, second] = await Promise.all([
    agentA.reserve(ref('race-a', 'agent-a'), ceilingOf()),
    agentB.reserve(ref('race-b', 'agent-b'), ceilingOf()),
  ]);
  assert.notEqual(first, second);
  const pending = await agentA.snapshot();
  assert.equal(pending.openAttempts, 2);
  assert.equal(pending.reservedTokens, 600);
  assert.deepEqual(new Set(pending.pendingReconciliation), new Set([first, second]));

  await Promise.all([
    agentA.settle(
      first,
      outcomeOf({ cost: { amount: 0.125, currency: 'USD', source: 'provider' } }),
    ),
    agentB.settle(
      second,
      outcomeOf({ cost: { amount: 0.25, currency: 'USD', source: 'provider' } }),
    ),
  ]);
  const snapshot = await agentA.snapshot();
  assert.equal(snapshot.settledAttempts, 2);
  assert.equal(snapshot.tokensUsed, 220);
  assert.equal(snapshot.costUsed, 0.375);
  assert.equal(snapshot.reservedTokens, 0);
  assert.deepEqual(snapshot.pendingReconciliation, []);
  const attempts = await agentA.listAttempts();
  assert.equal(attempts.find((attempt) => attempt.attemptId === first)?.ref.agentId, 'agent-a');
  assert.equal(attempts.find((attempt) => attempt.attemptId === second)?.ref.agentId, 'agent-b');
});

test('a directory request records its type and unreported usage without inventing tokens', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });

  const id = await ledger.reserve(
    ref('req-directory'),
    ceilingOf({ maxInputTokens: 20, maxOutputTokens: 4 }),
  );
  const snapshot = await ledger.settle(
    id,
    outcomeOf({
      purpose: 'directory',
      providerRequestId: null,
      status: 'ok',
      usage: null,
      cost: null,
    }),
  );
  assert.equal(snapshot.tokensUsed, 0);
  assert.equal(snapshot.reservedTokens, 24);
  assert.equal(snapshot.unknownTokenAttempts, 1);
  assert.ok(snapshot.pendingReconciliation.includes(id));
  const attempts = await ledger.listAttempts();
  assert.equal(attempts[0]?.outcome?.purpose, 'directory');
  assert.equal(attempts[0]?.outcome?.usage, null);
});

test('settle is idempotent and a duplicate terminal never double-charges', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });

  const id = await ledger.reserve(ref('req-idempotent'), ceilingOf());
  const first = await ledger.settle(
    id,
    outcomeOf({
      usage: { inputTokens: 50, outputTokens: 10, inputRelation: 'exclusive' },
      cost: { amount: 0.02, currency: 'USD', source: 'pricing' },
    }),
  );
  const second = await ledger.settle(
    id,
    outcomeOf({
      usage: { inputTokens: 500, outputTokens: 500, inputRelation: 'exclusive' },
      cost: { amount: 9, currency: 'USD', source: 'pricing' },
    }),
  );
  assert.equal(first.tokensUsed, 60);
  assert.equal(second.tokensUsed, 60);
  assert.equal(second.knownSubtotal, 0.02);
  assert.equal(second.attempts, 1);

  const lines = await readLines(path.join(root, 'attempts.jsonl'));
  assert.deepEqual(
    lines.map((line) => (line as { type: string }).type),
    ['reserve', 'settle'],
  );
});

test('crash recovery reconciles open holds from the append log, including a torn tail', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const first = await AttemptLedger.open({ runDir: root, clock });
  const id = await first.reserve(
    ref('req-crash'),
    ceilingOf({ maxInputTokens: 90, maxOutputTokens: 10 }),
  );
  await unlink(path.join(root, 'budget.json'));
  await appendFile(path.join(root, 'attempts.jsonl'), '{"schemaVersion":1,"type":"reserve"');

  const recovered = await AttemptLedger.open({ runDir: root, clock, runId: 'run-1' });
  const held = await recovered.snapshot();
  assert.equal(held.attempts, 1);
  assert.equal(held.openAttempts, 1);
  assert.equal(held.reservedTokens, 100);
  assert.equal(held.tokensUsed, 0);
  assert.ok(held.pendingReconciliation.includes(id));

  const settled = await recovered.settle(
    id,
    outcomeOf({
      usage: { inputTokens: 30, outputTokens: 10, inputRelation: 'exclusive' },
      cost: { amount: 0.01, currency: 'USD', source: 'pricing' },
    }),
  );
  assert.equal(settled.openAttempts, 0);
  assert.equal(settled.reservedTokens, 0);
  assert.equal(settled.tokensUsed, 40);
  assert.equal(settled.pendingReconciliation.length, 0);
  assert.equal(settled.costUsed, 0.01);
});

test('recovers legacy attempt records and usage metadata without restoring their limits', async (t) => {
  const root = await tempRun(t);
  const { clock, advance } = makeClock();
  const startedAt = clock.now();
  const reservedAt = new Date(startedAt).toISOString();
  const legacyCeiling = {
    ...ceilingOf(),
    maxCostUsd: 0.001,
    currency: 'USD',
    deadlineAt: startedAt + 1,
  };
  const reserve = {
    type: 'reserve',
    schemaVersion: 1,
    attemptId: 'legacy-settled',
    ref: ref('req-legacy-settled'),
    ceiling: legacyCeiling,
    reservedAt,
  };
  const lines = [
    reserve,
    {
      type: 'settle',
      schemaVersion: 1,
      attemptId: reserve.attemptId,
      outcome: outcomeOf(),
      accounting: {
        tokenAccounting: 'known',
        uncachedInputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 10,
        totalTokens: 110,
        costAccounting: 'known',
        costUsd: 0.01,
        conservativeHoldTokens: 0,
        conservativeHoldCostUsd: 0,
        pendingReconciliation: false,
      },
      settledAt: reservedAt,
    },
    { ...reserve, attemptId: 'legacy-open', ref: ref('req-legacy-open') },
  ];
  await writeFile(
    path.join(root, 'attempts.jsonl'),
    `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
  );

  // The materialized usage is stale. Rebuild it from the append log, not the cache.
  const staleTotals = {
    attempts: 0,
    settledAttempts: 0,
    openAttempts: 0,
    unknownTokenAttempts: 0,
    unknownCostAttempts: 0,
    pendingReconciliation: [],
    tokensUsed: 0,
    tokensByCategory: {
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    },
    costUsed: null,
    knownSubtotal: 0,
    reservedTokens: 0,
    reservedCostUsd: 0,
    overdrawn: false,
  };
  advance(12_000);
  await writeFile(
    path.join(root, 'budget.json'),
    JSON.stringify({
      schemaVersion: 1,
      runId: 'run-1',
      startedAt,
      pausedMs: 2_000,
      pauseStartedAt: startedAt + 9_000,
      stepsUsed: 1_001,
      updatedAt: new Date(clock.now()).toISOString(),
      policy: {
        maxSteps: 1_000,
        maxDurationMs: 7_000,
        maxTokens: 300,
        maxCost: { amount: 0.001, currency: 'USD' },
      },
      remaining: {
        stepsLeft: 0,
        durationLeftMs: 0,
        tokensLeft: 0,
        costLeft: 0,
        exhaustedBy: 'steps',
      },
      attempts: [],
      totals: staleTotals,
      snapshot: { ...staleTotals, stepsUsed: 1_001, durationMs: 7_000, exhaustedBy: 'steps' },
    }),
  );

  const ledger = await AttemptLedger.open({ runDir: root, clock });
  const recovered = await ledger.snapshot();
  assert.equal(recovered.stepsUsed, 1_001);
  assert.equal(recovered.durationMs, 7_000);
  assert.equal(recovered.tokensUsed, 110);
  assert.equal(recovered.reservedTokens, 300);
  assert.equal(recovered.costUsed, null, 'the open attempt has no known price');
  assert.equal(recovered.knownSubtotal, 0.01);
  assert.equal(recovered.overdrawn, false, 'legacy spend ceilings are not token estimates');
  assert.deepEqual(recovered.pendingReconciliation, ['legacy-open']);

  await ledger.resume();
  advance(1_000);
  const id = await ledger.reserve(ref('req-after-recovery'), ceilingOf());
  const continued = await ledger.settle(id, outcomeOf({ cost: null }));
  assert.equal(continued.durationMs, 8_000);
  assert.equal(continued.tokensUsed, 220);
  assert.equal(continued.costUsed, null);
  assert.equal(continued.knownSubtotal, 0.01);
  assert.deepEqual(continued.pendingReconciliation, ['legacy-open', id]);
  const projection = JSON.parse(await readFile(ledger.budgetPath, 'utf8'));
  assert.equal(Object.hasOwn(projection, 'policy'), false);
  assert.equal(Object.hasOwn(projection, 'remaining'), false);
  const [nextReserve, nextSettle] = (await readLines(ledger.attemptsPath)).slice(-2) as [
    { ceiling: Ceiling },
    { accounting: object },
  ];
  assert.deepEqual(nextReserve.ceiling, ceilingOf());
  assert.equal(Object.hasOwn(nextSettle.accounting, 'conservativeHoldCostUsd'), false);
});

test('final budget.json can be recomputed from raw attempt outcomes after recovery', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });
  const id = await ledger.reserve(ref('req-recompute'), ceilingOf());
  await ledger.settle(
    id,
    outcomeOf({
      usage: {
        inputTokens: 70,
        outputTokens: 30,
        cacheWriteTokens: 20,
        inputRelation: 'exclusive',
      },
      cost: { amount: 0.03, currency: 'USD', source: 'pricing' },
    }),
  );
  const log = await readLines(path.join(root, 'attempts.jsonl'));
  const settle = log.find((line) => (line as { type: string }).type === 'settle') as {
    outcome: {
      usage: {
        inputTokens: number;
        outputTokens: number;
        cacheWriteTokens: number;
        inputRelation: UsageInputRelation;
      };
    };
  };
  const tokens = accountAttemptTokens(settle.outcome.usage);
  assert.equal(tokens.status, 'known');
  const budget = JSON.parse(await readFile(path.join(root, 'budget.json'), 'utf8')) as {
    totals: { tokensUsed: number; knownSubtotal: number; costUsed: number };
    attempts: { outcome?: { usage?: unknown } }[];
  };
  assert.equal(tokens.status === 'known' ? tokens.totalTokens : -1, 120);
  assert.equal(budget.totals.tokensUsed, 120);
  assert.equal(budget.totals.knownSubtotal, 0.03);
  assert.equal(budget.totals.costUsed, 0.03);
  assert.deepEqual(budget.attempts[0]?.outcome?.usage, settle.outcome.usage);
});

test('extended attempt snapshots project to the strict base BudgetSnapshot', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });
  const id = await ledger.reserve(ref('req-project'), ceilingOf());
  await ledger.settle(
    id,
    outcomeOf({
      usage: { inputTokens: 40, outputTokens: 10, inputRelation: 'exclusive' },
      cost: { amount: 0.02, currency: 'USD', source: 'pricing' },
    }),
  );
  const snapshot = await ledger.snapshot();
  const projected = projectBudgetSnapshot(snapshot);
  assert.deepEqual(projected, budgetSnapshotSchema.parse(projected));
  assert.deepEqual(Object.keys(projected).sort(), [
    'costUsed',
    'durationMs',
    'stepsUsed',
    'tokensUsed',
  ]);
  assert.equal(projected.tokensUsed, 50);
  assert.equal(projected.costUsed, 0.02);
});

test('a known settlement replaces its provisional token estimate with the observed usage', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });

  const id = await ledger.reserve(
    ref('req-hold'),
    ceilingOf({ maxInputTokens: 150, maxOutputTokens: 50 }),
  );
  const open = await ledger.snapshot();
  assert.equal(open.reservedTokens, 200);
  assert.equal(open.tokensUsed, 0);
  assert.deepEqual(open.pendingReconciliation, [id]);

  const settled = await ledger.settle(
    id,
    outcomeOf({ usage: { inputTokens: 40, outputTokens: 10, inputRelation: 'exclusive' } }),
  );
  assert.equal(settled.reservedTokens, 0);
  assert.equal(settled.tokensUsed, 50);
  assert.equal(settled.costUsed, 0.01);
  assert.deepEqual(settled.pendingReconciliation, []);
});

test('steps, paused wall-clock, and subagent attempts do not double-charge duration', async (t) => {
  const root = await tempRun(t);
  const { clock, advance } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock, startedAt: clock.now() });
  await ledger.recordStep(2);
  await ledger.pause();
  advance(5_000);
  await ledger.resume();
  advance(1_000);

  const subagent = await AttemptLedger.open({ runDir: root, clock, startedAt: clock.now() });
  const id = await subagent.reserve(ref('req-subagent', 'subagent-1'), ceilingOf());
  advance(4_000);
  await subagent.settle(
    id,
    outcomeOf({
      durationMs: 4_000,
      usage: { inputTokens: 10, outputTokens: 5, inputRelation: 'exclusive' },
      cost: { amount: 0, currency: 'USD', source: 'pricing' },
    }),
  );

  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.stepsUsed, 2);
  assert.equal(snapshot.durationMs, 5_000);
  assert.equal(snapshot.tokensUsed, 15);
});

test('settings probe uses an independent setup session with the same attempts.jsonl format', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const setupDir = setupSessionDir(root);
  const setup = await AttemptLedger.open({ runDir: setupDir, clock, runId: 'setup' });
  const id = await setup.reserve(
    { requestId: 'setup-probe-1', sessionId: 'setup', agentId: 'setup' },
    ceilingOf({ maxInputTokens: 20, maxOutputTokens: 4 }),
  );
  const snapshot = await setup.settle(
    id,
    outcomeOf({
      purpose: 'probe',
      modelVersion: 'probe-model',
      providerRequestId: 'probe-request-1',
      usage: { inputTokens: 12, outputTokens: 3, inputRelation: 'exclusive' },
      cost: { amount: 0.001, currency: 'USD', source: 'pricing' },
    }),
  );
  assert.equal(snapshot.attempts, 1);
  assert.equal(snapshot.tokensUsed, 15);
  const lines = await readLines(path.join(setupDir, 'attempts.jsonl'));
  assert.equal(lines.length, 2);
  assert.equal((lines[0] as { schemaVersion: number }).schemaVersion, 1);
  assert.equal((lines[0] as { type: string }).type, 'reserve');
  assert.equal((lines[1] as { type: string }).type, 'settle');
  const other = await AttemptLedger.open({ runDir: path.join(root, 'run'), clock });
  assert.equal((await other.snapshot()).attempts, 0);
});

test('history summarizer accounts its model call through the attempt ledger', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });
  const profile: ModelProfile = {
    id: 'local:chat-1',
    endpointId: 'local',
    modelId: 'chat-1',
    credentialRef: 'cred-1',
    capabilities: {
      imageInput: false,
      structuredOutput: 'text_only',
      portableSchema: false,
      contextWindowTokens: 128_000,
      maxOutputTokens: 4_096,
      streaming: false,
    },
  };
  const summaryResult: SummaryOutput = {
    text: 'earlier work summarized',
    usage: {
      inputTokens: 40,
      outputTokens: 10,
      imageCount: null,
      costUsd: 0.002,
      cacheReadTokens: 15,
      cacheWriteTokens: 5,
    },
    callId: 'summary-call-1',
    degraded: false,
  };
  const model = {
    profile,
    act: async () => {
      throw new Error('act is not used by the history summarizer');
    },
    summarize: async (_input, opts) => {
      await accountTestSummary(opts, {
        purpose: 'history_summary',
        modelVersion: 'chat-1',
        providerRequestId: null,
        status: 'ok',
        usage: {
          inputTokens: 40,
          outputTokens: 10,
          cacheReadTokens: 15,
          cacheWriteTokens: 5,
          inputRelation: 'exclusive',
        },
        cost: { amount: 0.002, currency: 'USD', source: 'pricing' },
        durationMs: 0,
      });
      return summaryResult;
    },
  } as ModelPort;
  const summarize = modelTurnSummarizer(model, {
    accounting: {
      ledger,
      ref: { requestId: 'history-1', sessionId: 'session-1' },
      modelVersion: 'chat-1',
      ceiling: { maxInputTokens: 100, maxOutputTokens: 50 },
      usageRelation: 'exclusive',
    },
  });

  const text = await summarize([
    {
      goalText: 'old goal',
      conclusion: { terminal: 'Done', summary: 'old conclusion' },
      evidence: [],
      at: new Date(clock.now()).toISOString(),
    },
  ]);
  assert.equal(text, 'earlier work summarized');
  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.attempts, 1);
  assert.equal(snapshot.tokensUsed, 70);
  assert.equal(snapshot.costUsed, 0.002);
  assert.deepEqual(snapshot.tokensByCategory, {
    uncachedInputTokens: 40,
    cacheReadTokens: 15,
    cacheWriteTokens: 5,
    outputTokens: 10,
  });
  const attempts = await ledger.listAttempts();
  assert.equal(attempts[0]?.outcome?.purpose, 'history_summary');
  assert.equal(attempts[0]?.status, 'settled');

  const combined = reconcileSessionUsage([snapshot, snapshot]);
  assert.equal(combined.attempts, 2);
  assert.equal(combined.tokensUsed, 140);
  assert.equal(combined.knownSubtotal, 0.004);
  assert.equal(combined.costUsed, 0.004);
});

test('failed history summaries settle as pending conservative holds', async (t) => {
  const root = await tempRun(t);
  const { clock } = makeClock();
  const ledger = await AttemptLedger.open({ runDir: root, clock });
  const model = {
    profile: {
      id: 'local:chat-1',
      endpointId: 'local',
      modelId: 'chat-1',
      credentialRef: 'cred-1',
      capabilities: {
        imageInput: false,
        structuredOutput: 'text_only',
        portableSchema: false,
        contextWindowTokens: 128_000,
        maxOutputTokens: 4_096,
        streaming: false,
      },
    },
    act: async () => {
      throw new Error('unused');
    },
    summarize: async (_input, opts) => {
      await accountTestSummary(opts, {
        purpose: 'history_summary',
        modelVersion: 'chat-1',
        providerRequestId: null,
        status: 'timeout',
        usage: null,
        cost: null,
        durationMs: 0,
      });
      throw new CapyAgentError(ERROR.MODEL_TIMEOUT, 'timed out');
    },
  } as ModelPort;
  const summarize = modelTurnSummarizer(model, {
    accounting: {
      ledger,
      ref: { requestId: 'history-2', sessionId: 'session-1' },
      modelVersion: 'chat-1',
      ceiling: { maxInputTokens: 80, maxOutputTokens: 20 },
    },
  });

  await assert.rejects(
    summarize([
      {
        goalText: 'old goal',
        conclusion: { terminal: 'Done', summary: 'old conclusion' },
        evidence: [],
        at: new Date(clock.now()).toISOString(),
      },
    ]),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.MODEL_TIMEOUT,
  );
  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.tokensUsed, 0);
  assert.equal(snapshot.reservedTokens, 100);
  assert.equal(snapshot.pendingReconciliation.length, 1);
  const attempts = await ledger.listAttempts();
  assert.equal(attempts[0]?.outcome?.status, 'timeout');
  assert.equal(attempts[0]?.pendingReconciliation, true);
});
