import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { resumeRun } from '../../src/core/trace/resume.js';
import {
  FakeAssertions,
  ManualClock,
  makeAssertion,
  makeCheckpoint,
  makeFrame,
  makePendingEffect,
} from './fixtures.js';

test('refuses resume while a possibly executed side effect is unconfirmed', async () => {
  const assertions = new FakeAssertions(true);
  let captures = 0;

  await assert.rejects(
    resumeRun({
      checkpoint: makeCheckpoint({ pendingSideEffects: [makePendingEffect()] }),
      entryAssertions: [makeAssertion()],
      clock: new ManualClock(10_000),
      capture: async () => {
        captures += 1;
        return makeFrame();
      },
      assertions,
      assertionTimeoutMs: 1000,
      signal: new AbortController().signal,
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.RUN_RESUME_BLOCKED,
  );
  assert.equal(captures, 0);
  assert.equal(assertions.calls.length, 0);
});

test('also blocks when the pending effect lives only in the ledger', async () => {
  await assert.rejects(
    resumeRun({
      checkpoint: makeCheckpoint({
        ledger: {
          schemaVersion: 1,
          entries: {},
          pendingSideEffects: [makePendingEffect({ status: 'unknown' })],
        },
      }),
      entryAssertions: [makeAssertion()],
      clock: new ManualClock(10_000),
      capture: async () => makeFrame(),
      assertions: new FakeAssertions(true),
      assertionTimeoutMs: 1000,
      signal: new AbortController().signal,
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.RUN_RESUME_BLOCKED,
  );
});

test('re-observes and carries budget and step counters without resetting', async () => {
  const clock = new ManualClock(10_000);
  const frame = makeFrame();
  const assertions = new FakeAssertions(true);
  const signal = new AbortController().signal;
  let captures = 0;
  const checkpoint = makeCheckpoint();

  const resumed = await resumeRun({
    checkpoint,
    entryAssertions: [makeAssertion()],
    clock,
    capture: async (args) => {
      captures += 1;
      assert.equal(args.signal, signal);
      return frame;
    },
    assertions,
    assertionTimeoutMs: 1500,
    signal,
  });

  assert.equal(captures, 1);
  assert.equal(assertions.calls.length, 1);
  const call = assertions.calls[0];
  assert.ok(call);
  assert.equal(call.frame, frame);
  assert.equal(call.timeoutMs, 1500);
  assert.equal(call.signal, signal);

  assert.equal(resumed.frame, frame);
  assert.equal(resumed.observedAt, 10_000);
  assert.equal(resumed.budget.stepsUsed, 3);
  assert.equal(resumed.budget.durationMs, 1200);
  assert.equal(resumed.budget.tokensUsed, 900);
  assert.equal(resumed.budget.costUsed, null);
  assert.equal(resumed.budgetStartedAt, 8_800);
  assert.equal(resumed.nextStepOrdinal, 4);
  assert.equal(resumed.traceSeq, 3);
  assert.equal(resumed.resumedFrom, 3);
  assert.deepEqual(resumed.workflowState, checkpoint.workflowState);
  assert.equal(resumed.entryAssertionResults.length, 1);
});

test('refuses resume when the fresh frame fails the entry assertions', async () => {
  const assertions = new FakeAssertions(false);
  let captures = 0;

  await assert.rejects(
    resumeRun({
      checkpoint: makeCheckpoint(),
      entryAssertions: [makeAssertion()],
      clock: new ManualClock(5_000),
      capture: async () => {
        captures += 1;
        return makeFrame();
      },
      assertions,
      assertionTimeoutMs: 1000,
      signal: new AbortController().signal,
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.WORKFLOW_ASSERTION_FAILED,
  );
  assert.equal(captures, 1);
  assert.equal(assertions.calls.length, 1);
});

test('rejects an unsupported checkpoint schema version before touching the device', async () => {
  let captures = 0;

  await assert.rejects(
    resumeRun({
      checkpoint: makeCheckpoint({ schemaVersion: 2 }),
      entryAssertions: [makeAssertion()],
      clock: new ManualClock(5_000),
      capture: async () => {
        captures += 1;
        return makeFrame();
      },
      assertions: new FakeAssertions(true),
      assertionTimeoutMs: 1000,
      signal: new AbortController().signal,
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
  );
  assert.equal(captures, 0);
});

test('a confirmed side effect no longer blocks resume', async () => {
  const checkpoint = makeCheckpoint({
    pendingSideEffects: [makePendingEffect({ confirmation: 'executed' })],
  });

  const resumed = await resumeRun({
    checkpoint,
    entryAssertions: [makeAssertion()],
    clock: new ManualClock(10_000),
    capture: async () => makeFrame(),
    assertions: new FakeAssertions(true),
    assertionTimeoutMs: 1000,
    signal: new AbortController().signal,
  });
  assert.equal(resumed.checkpoint, checkpoint);
});

test('re-observes even when the run has no entry assertions', async () => {
  let captures = 0;
  const resumed = await resumeRun({
    checkpoint: makeCheckpoint(),
    entryAssertions: [],
    clock: new ManualClock(10_000),
    capture: async () => {
      captures += 1;
      return makeFrame();
    },
    assertions: new FakeAssertions(true),
    assertionTimeoutMs: 1000,
    signal: new AbortController().signal,
  });
  assert.equal(captures, 1);
  assert.deepEqual(resumed.entryAssertionResults, []);
});

test('refuses a tampered ledger with STORE_CHECKSUM_MISMATCH', async () => {
  let captures = 0;
  const checkpoint = makeCheckpoint();
  checkpoint.ledger.entries.quest = {
    field: 'quest.stage',
    value: 'two',
    source: 'observation',
    confidence: 'confirmed',
    stale: false,
    updatedAt: '2026-12-09T00:00:00Z',
  };

  await assert.rejects(
    resumeRun({
      checkpoint,
      entryAssertions: [],
      clock: new ManualClock(10_000),
      capture: async () => {
        captures += 1;
        return makeFrame();
      },
      assertions: new FakeAssertions(true),
      assertionTimeoutMs: 1000,
      signal: new AbortController().signal,
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_CHECKSUM_MISMATCH,
  );
  assert.equal(captures, 0);
});

test('refuses a checkpoint whose trace seq does not match the trace file', async () => {
  await assert.rejects(
    resumeRun({
      checkpoint: makeCheckpoint({ traceSeq: 3 }),
      entryAssertions: [],
      clock: new ManualClock(10_000),
      capture: async () => makeFrame(),
      assertions: new FakeAssertions(true),
      assertionTimeoutMs: 1000,
      signal: new AbortController().signal,
      expectation: { traceSeq: 2 },
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.STORE_CHECKSUM_MISMATCH,
  );
});

test('refuses a checkpoint recorded for another mode', async () => {
  await assert.rejects(
    resumeRun({
      checkpoint: makeCheckpoint({ mode: 'explore' }),
      entryAssertions: [],
      clock: new ManualClock(10_000),
      capture: async () => makeFrame(),
      assertions: new FakeAssertions(true),
      assertionTimeoutMs: 1000,
      signal: new AbortController().signal,
      expectation: { mode: 'rerun' },
    }),
    (error) => error instanceof CapyAgentError && error.code === ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
  );
});
