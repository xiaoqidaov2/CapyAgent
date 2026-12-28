import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ERROR } from '../../src/contracts/errors.js';
import type { RunEvent, RunRequest } from '../../src/contracts/run.js';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';
import type { ObservationRead, ReplaySource } from '../../src/core/loop/loop.js';
import { type LoopDependencies, type LoopRunOptions, runLoop } from '../../src/core/loop/loop.js';
import { canTransition, nextState, RUN_TRIGGER_VALUES } from '../../src/core/loop/state.js';
import { sleepAbortable } from '../../src/model/retry.js';
import {
  type AssertionScript,
  assertion,
  doneAction,
  eventsOfType,
  FakeClock,
  FakeDevice,
  FakeModel,
  type Harness,
  type ModelStep,
  makeHarness,
  makeObserver,
  makeRequest,
  screenshotAction,
  stateSequence,
  tapAction,
} from './fixtures.js';

function deps(
  harness: Harness,
  options: {
    model?: FakeModel;
    observer?: { read: (args: { ledger: never }) => Promise<ObservationRead> };
    replay?: ReplaySource;
  } = {},
): LoopDependencies {
  return {
    ports: harness.ports,
    model: options.model ?? new FakeModel([{ kind: 'action', action: doneAction() }]),
    device: harness.device,
    observer: (options.observer ?? makeObserver()) as unknown as LoopDependencies['observer'],
    ...(options.replay === undefined ? {} : { replay: options.replay }),
  };
}

function runOptions(signal: AbortSignal, extra: Partial<LoopRunOptions> = {}): LoopRunOptions {
  return { signal, ...extra };
}

async function run(
  harness: Harness,
  request: RunRequest,
  options: {
    model?: FakeModel;
    observer?: { read: (args: { ledger: never }) => Promise<ObservationRead> };
    replay?: ReplaySource;
    run?: Partial<LoopRunOptions>;
    signal?: AbortSignal;
  } = {},
) {
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;
  return runLoop(deps(harness, options), request, runOptions(signal, options.run));
}

const passGoal: AssertionScript = (assertions) =>
  assertions.every((item) => 'templateId' in item && item.templateId === 'goal');

/** Goal holds once `ready()` says so; post-conditions always hold. */
function goalWhen(ready: () => boolean): AssertionScript {
  return (assertions) =>
    assertions.every((item) =>
      'templateId' in item && item.templateId === 'goal' ? ready() : item.kind === 'template',
    );
}

function tapScript(count: number, action = tapAction(0.5, 0.5)): ModelStep[] {
  return Array.from({ length: count }, () => ({ kind: 'action' as const, action }));
}

/* ------------------------------------------------------------ seven steps */

test('drives the seven steps to Done and records trace, checkpoint and budget', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: doneAction() },
  ]);
  // The goal only holds once the model has taken both decisions.
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 2) });
  const result = await run(harness, makeRequest(), { model });

  assert.equal(result.terminal, 'Done');
  assert.equal(result.modelCalls, 2);
  assert.equal(model.calls, 2);
  assert.deepEqual(harness.device.clicks, [{ x: 0.5, y: 0.5 }]);

  // Probe, one tap round, one done round.
  assert.deepEqual(stateSequence(harness.recorded.events).slice(0, 6), [
    'Idle->Probing',
    'Probing->Observing',
    'Observing->Deciding',
    'Deciding->Guarding',
    'Guarding->Acting',
    'Acting->Verifying',
  ]);
  const types = harness.recorded.events.map((event) => event.type);
  for (const expected of [
    'run.started',
    'probe.completed',
    'observe.completed',
    'decision.ready',
    'action.dispatched',
    'verify.completed',
    'context.assembled',
    'model.called',
    'checkpoint.written',
    'budget.updated',
    'run.ended',
  ]) {
    assert.ok(types.includes(expected as RunEvent['type']), `missing ${expected}`);
  }

  assert.equal(harness.recorded.traceSteps.length, 2);
  assert.deepEqual(
    harness.recorded.traceSteps.map((step) => step.seq),
    [1, 2],
  );
  assert.equal(harness.recorded.checkpoints.length, 3); // run-start + one per round
  const last = harness.recorded.checkpoints.at(-1);
  assert.equal(last?.budget.stepsUsed, 2);
  assert.equal(last?.traceSeq, 2);
  assert.equal(result.budget.stepsUsed, 2);
  assert.equal(harness.recorded.modelCalls.length, 2);

  const ended = eventsOfType(harness.recorded.events, 'run.ended');
  assert.equal(ended.length, 1);
  assert.equal(ended[0]?.terminal, 'Done');
});

test('a done action is only Done when the runtime goal assertions pass', async () => {
  const harness = makeHarness({ assertionsPass: () => false });
  const model = new FakeModel([{ kind: 'action', action: doneAction() }, { kind: 'parse-failed' }]);
  const result = await run(harness, makeRequest(), { model });

  assert.equal(model.calls, 2, 'the unverified done action must lead to another decision');
  assert.equal(result.terminal, 'Failed');
  assert.equal(result.errorCode, ERROR.MODEL_PARSE_FAILED);
  assert.equal(harness.recorded.traceSteps.length, 1);
  assert.equal(harness.recorded.traceSteps[0]?.status, 'failed');
});

/* --------------------------------------------------------- invalid actions */

test('an out-of-bounds coordinate is rejected before any input is sent', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const model = new FakeModel([
    { kind: 'action', action: tapAction(1.4, 0.5) },
    { kind: 'action', action: doneAction() },
  ]);
  const result = await run(harness, makeRequest(), { model });

  assert.equal(result.terminal, 'Failed');
  assert.equal(result.errorCode, ERROR.MODEL_ACTION_INVALID);
  assert.equal(harness.device.clicks.length, 0);
  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected.length, 0, 'a malformed action fails before the guard');
  const called = eventsOfType(harness.recorded.events, 'model.called');
  assert.equal(called.at(-1)?.outcome, 'parse_failed');
});

test('a tap whose anchor cannot be resolved is rejected by the guard, never dispatched', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const model = new FakeModel([
    {
      kind: 'action',
      action: {
        kind: 'tap',
        target: {
          strategy: 'template',
          templateId: 'missing',
          region: { x: 0, y: 0, width: 1, height: 1 },
          threshold: 0.9,
        },
        expectedPost: [assertion('post')],
        sideEffect: 'reversible',
        reason: 'press the missing button',
      },
    },
    { kind: 'action', action: doneAction() },
  ]);
  const result = await run(harness, makeRequest(), { model });

  assert.equal(harness.device.clicks.length, 0);
  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.check, 'coordinate_bounds');
  assert.equal(rejected[0]?.code, ERROR.MODEL_ACTION_INVALID);
  assert.equal(rejected[0]?.detail, 'anchor_not_found');
  // A rejected round still commits and terminates through Verifying.
  assert.equal(harness.recorded.traceSteps[0]?.status, 'failed');
  assert.equal(result.terminal, 'Done');
});

test('a tool outside the whitelist is rejected with MODEL_TOOL_NOT_ALLOWED', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const model = new FakeModel([
    { kind: 'action', action: { ...tapAction(0.5, 0.5), kind: 'notARealTool' } as never },
  ]);
  const result = await run(harness, makeRequest(), { model });

  assert.equal(result.terminal, 'Failed');
  assert.equal(result.errorCode, ERROR.MODEL_TOOL_NOT_ALLOWED);
  assert.equal(harness.device.clicks.length, 0);
});

/* ------------------------------------------------------------ model errors */

test('a model timeout ends the run with MODEL_TIMEOUT and no input', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const model = new FakeModel([{ kind: 'timeout' }]);
  const result = await run(harness, makeRequest(), { model, run: { modelTimeoutMs: 200 } });

  assert.equal(result.terminal, 'Failed');
  assert.equal(result.errorCode, ERROR.MODEL_TIMEOUT);
  assert.equal(harness.device.clicks.length, 0);
  // 超时不能变成空响应：保留 MODEL_TIMEOUT 码，reason 带已用时间与配置上限。
  assert.match(result.reason ?? '', /timed out after \d+ms \(limit 200ms\)/);
  const called = eventsOfType(harness.recorded.events, 'model.called');
  assert.equal(called.length, 1);
  assert.equal(called[0]?.outcome, 'timeout');
});

for (const timedOut of [true, false]) {
  test(
    timedOut
      ? 'a model deadline settles a hanging attempt without waiting for the port'
      : 'stopping a run settles a hanging model attempt as aborted',
    async (t) => {
      const runDir = await mkdtemp(join(tmpdir(), 'capyagent-model-stop-'));
      t.after(() => rm(runDir, { recursive: true, force: true }));
      const runId = 'model-stop';
      const harness = makeHarness({ assertionsPass: passGoal });
      const ledger = await AttemptLedger.open({ runDir, runId, clock: harness.ports.clock });
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const portFinished = Promise.withResolvers<void>();
      const model = new FakeModel([]);
      model.act = async (_input, { accounting }) => {
        const callLedger = accounting?.ledger;
        assert.ok(accounting && callLedger);
        const id = await callLedger.reserve(accounting.ref, {
          maxInputTokens: 100,
          maxOutputTokens: 20,
        });
        started.resolve();
        // A port can ignore abort and deliver a paid response after the caller returned.
        await reply.promise;
        try {
          const usage = { inputTokens: 90, outputTokens: 10, imageCount: 0, costUsd: 1 };
          await callLedger.settle(id, {
            purpose: 'act',
            modelVersion: model.profile.modelId,
            status: 'ok',
            usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
            cost: { amount: 1, currency: 'USD', source: 'provider' },
            durationMs: 1,
          });
          const action = tapAction(0.5, 0.5);
          return { action, rawText: JSON.stringify(action), usage, callId: 'late' };
        } finally {
          portFinished.resolve();
        }
      };

      t.mock.timers.enable({ apis: ['setTimeout'] });
      const running = run(harness, makeRequest(), {
        model,
        signal: controller.signal,
        run: { runId, ledger, modelTimeoutMs: 50 },
      });
      await started.promise;
      if (timedOut) t.mock.timers.tick(50);
      else controller.abort();
      const result = await running;
      const attemptsAtReturn = await ledger.listAttempts();
      reply.resolve();
      await portFinished.promise;

      assert.equal(result.terminal, timedOut ? 'Failed' : 'Aborted');
      assert.equal(result.errorCode, timedOut ? ERROR.MODEL_TIMEOUT : undefined);
      assert.equal(harness.device.clicks.length, 0);
      assert.deepEqual(
        eventsOfType(harness.recorded.events, 'model.called').map((event) => event.outcome),
        [timedOut ? 'timeout' : 'aborted'],
      );
      assert.equal(attemptsAtReturn[0]?.outcome?.status, timedOut ? 'timeout' : 'aborted');
      assert.deepEqual(await ledger.listAttempts(), attemptsAtReturn);
    },
  );
}

for (const purpose of ['act', 'summarize'] as const) {
  test(
    purpose === 'act'
      ? 'a decision timeout cancels model retry backoff'
      : 'a summary timeout cancels model retry backoff without cancelling the next decision',
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const backoffStarted = Promise.withResolvers<void>();
      const portFinished = Promise.withResolvers<void>();
      let retries = 0;
      async function afterBackoff<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
        const wait = sleepAbortable(100, signal);
        backoffStarted.resolve();
        try {
          await wait;
          retries++;
          return await send();
        } finally {
          portFinished.resolve();
        }
      }
      const model = new FakeModel([
        { kind: 'action', action: tapAction(0.4, 0.4) },
        { kind: 'action', action: tapAction(0.5, 0.5, { reason: 'tap a second control' }) },
        { kind: 'action', action: doneAction() },
      ]);
      if (purpose === 'act') {
        const act = model.act.bind(model);
        model.act = (input, opts) => afterBackoff(opts.signal, () => act(input, opts));
      } else {
        const summarize = model.summarize.bind(model);
        model.summarize = (input, opts) => afterBackoff(opts.signal, () => summarize(input, opts));
      }
      const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 3) });
      const running = run(harness, makeRequest(), {
        model,
        run: { modelTimeoutMs: 50, trajectoryLimit: 1, summaryEverySteps: 1 },
      });
      await backoffStarted.promise;
      t.mock.timers.tick(50);
      const result = await running;
      t.mock.timers.tick(100);
      await portFinished.promise;

      assert.equal(result.terminal, purpose === 'act' ? 'Failed' : 'Done');
      assert.equal(retries, 0, 'the transport must not send after the deadline');
      assert.deepEqual(
        eventsOfType(harness.recorded.events, 'model.called')
          .filter((event) => event.purpose === purpose)
          .map((event) => event.outcome),
        ['timeout'],
      );
    },
  );
}

test('parse failure after the single retry fails the run with MODEL_PARSE_FAILED', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const model = new FakeModel([{ kind: 'parse-failed' }]);
  const result = await run(harness, makeRequest(), { model });

  assert.equal(result.terminal, 'Failed');
  assert.equal(result.errorCode, ERROR.MODEL_PARSE_FAILED);
  // The adapter was told to allow exactly one parse retry, and it used both tries.
  assert.equal(model.options[0]?.parseRetries, 1);
  assert.equal(model.actAttempts, 2);
  const called = eventsOfType(harness.recorded.events, 'model.called');
  assert.equal(called.at(-1)?.outcome, 'parse_failed');
  assert.equal(harness.device.clicks.length, 0);
});

/* --------------------------------------------------------------- usage */

test('a run can start and resume beyond historical limits while retaining usage', async (t) => {
  const runDir = await mkdtemp(join(tmpdir(), 'capyagent-long-run-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const runId = 'long-run';
  const clock = new FakeClock();
  const startedAt = clock.now();
  const ledger = await AttemptLedger.open({ runDir, runId, clock });
  await ledger.recordStep(1_000);
  for (const requestId of ['earlier-summary-1', 'earlier-summary-2']) {
    const id = await ledger.reserve(
      { requestId, runId, agentId: 'main' },
      { maxInputTokens: 105_000, maxOutputTokens: 10 },
    );
    await ledger.settle(id, {
      purpose: 'summarize',
      modelVersion: 'model-test',
      status: 'ok',
      usage: { inputTokens: 105_000, outputTokens: 10, inputRelation: 'exclusive' },
      cost: { amount: 1, currency: 'USD', source: 'provider' },
      durationMs: 0,
    });
  }
  clock.advance(610_000);

  const priced = { inputTokens: 20, outputTokens: 5, imageCount: 0, costUsd: 0.5 };
  const initialModel = new FakeModel(
    [{ kind: 'action', action: tapAction(0.4, 0.4) }, { kind: 'parse-failed' }],
    { usage: priced },
  );
  const resumedModel = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5), usage: { ...priced, costUsd: null } },
    { kind: 'action', action: doneAction(), usage: priced },
    { kind: 'parse-failed' },
  ]);
  const stop = new AbortController();
  const harness = makeHarness({
    clock,
    assertionsPass: goalWhen(() => resumedModel.calls >= 2),
    onEvent: (event) => {
      if (event.type === 'budget.updated') stop.abort();
    },
  });
  const request = makeRequest();
  const first = await run(harness, request, {
    model: initialModel,
    run: { runDir, runId },
    signal: stop.signal,
  });
  assert.equal(first.terminal, 'Aborted');
  const checkpoint = harness.recorded.checkpoints.at(-1);
  assert.ok(checkpoint);
  assert.deepEqual(checkpoint.budget, {
    stepsUsed: 1_001,
    durationMs: 610_000,
    tokensUsed: 210_045,
    costUsed: 2.5,
  });

  const result = await run(harness, request, {
    model: resumedModel,
    run: { runDir, runId, resume: { checkpoint, budgetStartedAt: startedAt } },
  });
  const expected = { stepsUsed: 1_003, durationMs: 610_000, tokensUsed: 210_095, costUsed: null };
  assert.equal(result.terminal, 'Done');
  assert.equal(result.modelCalls, 3);
  assert.equal(result.resumedFrom, checkpoint.traceSeq);
  assert.deepEqual(harness.device.clicks, [
    { x: 0.4, y: 0.4 },
    { x: 0.5, y: 0.5 },
  ]);
  assert.deepEqual(result.budget, expected);
  assert.deepEqual(harness.recorded.checkpoints.at(-1)?.budget, expected);
  const update = eventsOfType(harness.recorded.events, 'budget.updated').at(-1);
  assert.deepEqual(
    {
      stepsUsed: update?.stepsUsed,
      durationMs: update?.durationMs,
      tokensUsed: update?.tokensUsed,
      costUsed: update?.costUsed,
    },
    expected,
  );
  const accounted = await ledger.snapshot();
  assert.equal(accounted.settledAttempts, 5);
  assert.equal(accounted.knownSubtotal, 3);
  assert.equal(accounted.unknownCostAttempts, 1);
});

test('resuming from an unpriced checkpoint without a ledger does not report a partial cost as known', async () => {
  const stop = new AbortController();
  const clock = new FakeClock();
  const startedAt = clock.now();
  const runId = 'transient-resume';
  const model = new FakeModel(
    [{ kind: 'action', action: doneAction() }, { kind: 'parse-failed' }],
    { usage: { inputTokens: 20, outputTokens: 5, imageCount: 0, costUsd: 0.5 } },
  );
  const harness = makeHarness({
    clock,
    assertionsPass: goalWhen(() => model.calls > 0),
    onEvent: (event) => {
      if (event.type === 'budget.updated') stop.abort();
    },
  });
  const request = makeRequest();
  await run(harness, request, {
    model: new FakeModel([...tapScript(1), { kind: 'parse-failed' }]),
    run: { runId },
    signal: stop.signal,
  });
  const checkpoint = harness.recorded.checkpoints.at(-1);
  assert.ok(checkpoint);
  assert.equal(checkpoint.budget.tokensUsed, 15);
  assert.equal(checkpoint.budget.costUsed, null);

  const result = await run(harness, request, {
    model,
    run: { runId, resume: { checkpoint, budgetStartedAt: startedAt } },
  });
  assert.equal(result.terminal, 'Done');
  assert.equal(result.budget.tokensUsed, 40);
  assert.equal(result.budget.costUsed, null);
});

/* ---------------------------------------------------------------- cancel */

test('cancelling while observing aborts before any input', async () => {
  const controller = new AbortController();
  const clock = new FakeClock();
  const device = new FakeDevice(clock, {
    onScreenshot: (call) => {
      if (call === 1) controller.abort();
    },
  });
  const harness = makeHarness({ clock, device, assertionsPass: () => false });
  const model = new FakeModel(tapScript(3));
  const result = await run(harness, makeRequest(), { model, signal: controller.signal });

  assert.equal(result.terminal, 'Aborted');
  assert.equal(harness.device.clicks.length, 0);
  assert.equal(model.calls, 0, 'no decision is taken after the observation is cancelled');
  const ended = eventsOfType(harness.recorded.events, 'run.ended');
  assert.equal(ended[0]?.terminal, 'Aborted');
});

test('cancelling during a model call aborts the run without dispatching', async () => {
  const harness = makeHarness({ assertionsPass: () => false });
  const controller = new AbortController();
  const model = new FakeModel(tapScript(3), {
    onAct: (call) => {
      if (call === 1) controller.abort();
    },
  });
  const result = await run(harness, makeRequest(), {
    model,
    signal: controller.signal,
  });

  assert.equal(result.terminal, 'Aborted');
  assert.equal(harness.device.clicks.length, 0);
});

test('cancelling while awaiting authorization aborts without sending input', async () => {
  const harness = makeHarness({ assertionsPass: () => false });
  const controller = new AbortController();
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5, { sideEffect: 'dangerous' }) },
  ]);
  const result = await runLoop(
    {
      ports: {
        ...harness.ports,
        authorization: {
          request: async () => {
            controller.abort();
            return { authId: 'auth-1', granted: true };
          },
        },
      },
      model,
      device: harness.device,
      observer: makeObserver() as unknown as LoopDependencies['observer'],
    },
    makeRequest(),
    runOptions(controller.signal),
  );

  assert.equal(result.terminal, 'Aborted');
  assert.equal(harness.device.clicks.length, 0);
  assert.deepEqual(stateSequence(harness.recorded.events).slice(-2), [
    'Guarding->AwaitingAuthorization',
    'AwaitingAuthorization->Aborted',
  ]);
});

test('cancelling after the input was sent records a pending side effect for dangerous steps', async () => {
  const device = new FakeDevice(new FakeClock(), { outcome: 'unknown' });
  const harness = makeHarness({ device, assertionsPass: () => false });
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5, { sideEffect: 'dangerous' }) },
  ]);
  const result = await runLoop(
    {
      ports: harness.ports,
      model,
      device: harness.device,
      observer: makeObserver() as unknown as LoopDependencies['observer'],
    },
    makeRequest(),
    runOptions(new AbortController().signal),
  );

  assert.equal(result.terminal, 'Aborted');
  assert.equal(result.pendingSideEffects.length, 1);
  assert.equal(result.pendingSideEffects[0]?.confirmation, 'pending');
  assert.equal(result.pendingSideEffects[0]?.status, 'unknown');
  assert.equal(harness.device.clicks.length, 1);
});

test('cancelling while the guard reads the window aborts without input', async () => {
  const controller = new AbortController();
  const clock = new FakeClock();
  const device = new FakeDevice(clock, {
    onWindowState: () => controller.abort(),
  });
  const harness = makeHarness({ clock, device, assertionsPass: () => false });
  const model = new FakeModel(tapScript(3));
  const result = await run(harness, makeRequest(), { model, signal: controller.signal });

  assert.equal(result.terminal, 'Aborted');
  assert.equal(harness.device.clicks.length, 0);
  assert.deepEqual(stateSequence(harness.recorded.events).slice(-1), ['Guarding->Aborted']);
});

test('cancelling while the input is being dispatched aborts the run', async () => {
  const controller = new AbortController();
  const clock = new FakeClock();
  const device = new FakeDevice(clock, {
    onClick: () => {
      controller.abort();
      return undefined;
    },
  });
  const harness = makeHarness({ clock, device, assertionsPass: () => false });
  const model = new FakeModel(tapScript(3));
  const result = await run(harness, makeRequest(), { model, signal: controller.signal });

  assert.equal(result.terminal, 'Aborted');
  assert.deepEqual(stateSequence(harness.recorded.events).slice(-1), ['Acting->Aborted']);
});

test('cancelling while the post-condition is verified aborts the run', async () => {
  const controller = new AbortController();
  const harness = makeHarness({
    assertionsPass: () => false,
    onAssert: (call) => {
      // Call 1 is the goal check during observation; call 2 is the post-check.
      if (call === 2) controller.abort();
    },
  });
  const model = new FakeModel(tapScript(3));
  const result = await run(harness, makeRequest(), { model, signal: controller.signal });

  assert.equal(result.terminal, 'Aborted');
  assert.equal(harness.device.clicks.length, 1);
  assert.deepEqual(stateSequence(harness.recorded.events).slice(-1), ['Verifying->Aborted']);
});

/* -------------------------------------------------------- verification */

test('a failed verification re-enters Observing and never jumps back to Acting', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: tapAction(0.2, 0.2) },
    { kind: 'action', action: doneAction() },
    { kind: 'parse-failed' },
  ]);
  const harness = makeHarness({
    assertionsPass: (assertions, call) => model.calls >= 3 && passGoal(assertions, call),
  });
  const result = await run(harness, makeRequest(), { model });

  const sequence = stateSequence(harness.recorded.events);
  assert.deepEqual(sequence.slice(6, 12), [
    'Verifying->Observing',
    'Observing->Deciding',
    'Deciding->Guarding',
    'Guarding->Acting',
    'Acting->Verifying',
    'Verifying->Observing',
  ]);
  assert.equal(
    sequence.some((step) => step === 'Verifying->Acting'),
    false,
    'TRD §4.10A forbids Verifying -> Acting',
  );
  // Every retry round re-observes: 3 rounds -> 3 screenshots plus 2 verify frames.
  assert.ok(harness.device.screenshots >= 5);
  assert.equal(harness.device.clicks.length, 2);
  assert.deepEqual(
    harness.recorded.traceSteps.map((step) => step.status),
    ['failed', 'failed', 'success'],
  );
  assert.equal(result.terminal, 'Done');
});

test('a dangerous action waits for authorization before input', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5, { sideEffect: 'dangerous' }) },
  ]);
  const harness = makeHarness({
    assertionsPass: goalWhen(() => harness.device.clicks.length > 0),
  });
  const result = await run(harness, makeRequest(), { model });

  assert.equal(result.terminal, 'Done');
  assert.equal(harness.recorded.authRequests.length, 1);
  assert.equal(harness.recorded.authRequests[0]?.sideEffect, 'dangerous');
  assert.equal(harness.device.clicks.length, 1);
  assert.ok(
    stateSequence(harness.recorded.events).includes('Guarding->AwaitingAuthorization'),
    'the run must pause for authorization',
  );
});

test('a refused authorization sends nothing and commits the refusal', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5, { sideEffect: 'dangerous' }) },
    { kind: 'action', action: doneAction() },
    { kind: 'parse-failed' },
  ]);
  const harness = makeHarness({
    assertionsPass: goalWhen(() => model.calls >= 2),
    authorization: () => ({ authId: 'auth-1', granted: false, reason: 'not now' }),
  });
  const result = await run(harness, makeRequest(), { model });

  assert.equal(harness.device.clicks.length, 0);
  assert.equal(harness.recorded.traceSteps[0]?.status, 'failed');
  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.code, ERROR.AUTHORIZATION_REQUIRED);
  assert.equal(rejected[0]?.check, 'dangerous_authorization');
  assert.equal(result.terminal, 'Done');
});

test('the guard rejects when the window is gone and commits the rejection', async () => {
  const device = new FakeDevice(new FakeClock(), { window: { windowExists: false } });
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: doneAction() },
    { kind: 'parse-failed' },
  ]);
  const harness = makeHarness({ device, assertionsPass: goalWhen(() => model.calls >= 2) });
  const result = await run(harness, makeRequest(), { model });

  assert.equal(harness.device.clicks.length, 0);
  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.check, 'window_state');
  assert.equal(rejected[0]?.code, ERROR.DEVICE_WINDOW_LOST);
  assert.equal(harness.recorded.traceSteps[0]?.status, 'failed');
  assert.equal(result.terminal, 'Done');
});

/* ----------------------------------------------------------- no progress */

test('exploration forces one strategy change, then fails when still stuck', async () => {
  const harness = makeHarness({ assertionsPass: () => false });
  const model = new FakeModel([...tapScript(6), { kind: 'parse-failed' }]);
  const result = await run(harness, makeRequest(), { model, run: { noProgressWindowSteps: 3 } });

  const detected = eventsOfType(harness.recorded.events, 'no_progress.detected');
  assert.equal(detected.length, 2, 'one forced strategy change, then the stop');
  assert.equal(detected[0]?.repeatedActionCount, 3);
  assert.equal(result.terminal, 'Failed');
  assert.match(result.reason ?? '', /no progress/);
  // 3 rounds to trigger, then 3 more with the correction injected.
  assert.equal(model.calls, 6);
  // The correction reaches exactly the decision right after detection.
  assert.match(model.inputs[3]?.lastResult?.correction ?? '', /change strategy/);
  assert.deepEqual(
    model.inputs.slice(4).map((input) => input.lastResult?.correction),
    [undefined, undefined],
  );
});

test('replay mode never calls the model and follows the recorded actions', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const model = new FakeModel([{ kind: 'action', action: doneAction() }], {
    onAct: () => {
      throw new Error('the model must never be called in rerun mode');
    },
  });
  const actions = [tapAction(0.5, 0.5), doneAction()];
  let index = 0;
  const replay: ReplaySource = {
    next: async () => {
      const action = actions[index];
      index += 1;
      return action === undefined ? undefined : { action, source: 'workflow' };
    },
  };
  const result = await run(
    harness,
    makeRequest({
      mode: 'rerun',
      workflowRef: { id: 'wf', version: '1.0.0', contentHash: 'c'.repeat(64) },
    }),
    { model, replay },
  );

  assert.equal(result.terminal, 'Done');
  assert.equal(result.modelCalls, 0);
  assert.equal(model.calls, 0);
  assert.equal(model.summarizeCalls, 0);
  assert.equal(harness.recorded.modelCalls.length, 0);
  assert.equal(harness.device.clicks.length, 1);
  const decisions = eventsOfType(harness.recorded.events, 'decision.ready');
  assert.equal(
    decisions.every((event) => event.source === 'workflow'),
    true,
  );
});

test('replay mode fails without a replay source instead of calling the model', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const model = new FakeModel([{ kind: 'action', action: doneAction() }]);
  const result = await run(
    harness,
    makeRequest({
      mode: 'rerun',
      workflowRef: { id: 'wf', version: '1.0.0', contentHash: 'c'.repeat(64) },
    }),
    { model },
  );

  assert.equal(result.terminal, 'Failed');
  assert.equal(model.calls, 0);
});

test('a probe failure ends the run before run.started', async () => {
  const harness = makeHarness({
    probe: async () => {
      throw new Error('no compatible window');
    },
  });
  const model = new FakeModel([{ kind: 'action', action: doneAction() }]);
  const result = await run(harness, makeRequest(), { model });

  assert.equal(result.terminal, 'Failed');
  assert.equal(result.errorCode, ERROR.ENVIRONMENT_UNSUPPORTED);
  assert.deepEqual(stateSequence(harness.recorded.events), ['Idle->Probing', 'Probing->Failed']);
  assert.equal(
    harness.recorded.events.some((event) => event.type === 'run.started'),
    false,
  );
  assert.equal(model.calls, 0);
});

test('every emitted transition is one the registered table allows', async () => {
  const model = new FakeModel([
    { kind: 'action', action: screenshotAction() },
    { kind: 'action', action: doneAction() },
    { kind: 'parse-failed' },
  ]);
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 2) });
  await run(harness, makeRequest(), { model });

  const states = harness.recorded.events.filter((event) => event.type === 'run.state');
  assert.ok(states.length > 0);
  for (const event of states) {
    if (event.type !== 'run.state') continue;
    const registered = RUN_TRIGGER_VALUES.some(
      (trigger) =>
        canTransition(event.from, trigger) && nextState(event.from, trigger) === event.to,
    );
    assert.ok(registered, `${event.from} -> ${event.to} must be a registered move`);
  }
});

/* ------------------------------------------- stable after-frame (Issue #30) */

test('the after-frame is captured through screenshotStable, not a bare screenshot', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: doneAction() },
  ]);
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 2) });
  harness.device.withStableResult({ stable: false, observedChange: true });

  const result = await run(harness, makeRequest(), { model });

  // 后置帧只截了一次，走的是稳定帧路径。
  assert.equal(harness.device.stableCalls, 1, 'the tap round must wait for a settled frame');
  const verified = eventsOfType(harness.recorded.events, 'verify.completed');
  assert.equal(verified.length, 2, 'tap round plus done round');
  // `Done` 那一轮不重新截图，所以只有动作那轮带稳定判定。
  assert.deepEqual(verified[0]?.frameStability, {
    stable: false,
    observedChange: true,
    polls: 1,
    elapsedMs: 7,
  });
  assert.equal(verified[1]?.frameStability, undefined);
  // 超时帧不等于失败：断言照样判，这轮目标是“已完成”，所以仍能 Done。
  assert.equal(result.terminal, 'Done');
});

test('stableFrameTimeoutMs: 0 falls back to an immediate screenshot', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: doneAction() },
  ]);
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 2) });

  const result = await run(harness, makeRequest(), {
    model,
    run: { stableFrameTimeoutMs: 0 },
  });

  assert.equal(harness.device.stableCalls, 0, 'timeout 0 must not wait for a settled frame');
  assert.ok(harness.device.screenshots >= 2, 'the after-frame still has to be captured');
  assert.equal(result.terminal, 'Done');
  const verified = eventsOfType(harness.recorded.events, 'verify.completed');
  assert.equal(verified[0]?.frameStability, undefined);
});
