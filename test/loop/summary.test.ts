import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { RunRequest } from '../../src/contracts/run.js';
import { type LoopDependencies, type LoopRunOptions, runLoop } from '../../src/core/loop/loop.js';
import {
  type AssertionScript,
  doneAction,
  eventsOfType,
  FakeModel,
  type Harness,
  type ModelStep,
  makeHarness,
  makeObserver,
  makeRequest,
  tapAction,
} from './fixtures.js';

/** Post-assertions pass; the goal holds only once the last scripted decision ran. */
function goalAfter(model: FakeModel, taps: number): AssertionScript {
  return (assertions) =>
    assertions.every((item) =>
      'templateId' in item && item.templateId === 'goal'
        ? model.calls >= taps + 1
        : 'templateId' in item,
    );
}

function tapScript(count: number): ModelStep[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: 'action' as const,
    action: tapAction(0.5, 0.5, { reason: `tap step ${index + 1}` }),
  }));
}

function deps(harness: Harness, model: FakeModel): LoopDependencies {
  return {
    ports: harness.ports,
    model,
    device: harness.device,
    observer: makeObserver() as unknown as LoopDependencies['observer'],
  };
}

async function run(
  harness: Harness,
  request: RunRequest,
  model: FakeModel,
  options: Partial<LoopRunOptions> = {},
) {
  return runLoop(deps(harness, model), request, {
    signal: new AbortController().signal,
    noProgressWindowSteps: 20,
    ...options,
  });
}

test('a long run compresses steps that fall out of the window into summaries', async () => {
  const model = new FakeModel([...tapScript(6), { kind: 'action', action: doneAction() }], {
    summary: { text: 'first stage: six taps, state unchanged' },
  });
  const harness = makeHarness({ assertionsPass: goalAfter(model, 6) });
  const result = await run(harness, makeRequest(), model, {
    trajectoryLimit: 2,
    summaryEverySteps: 2,
  });

  assert.equal(result.terminal, 'Done');
  assert.ok(model.summarizeCalls >= 1, 'the stage summary must run');
  assert.equal(model.summaryInputs[0]?.steps.length, 2);

  const lastInput = model.inputs.at(-1);
  assert.ok(lastInput !== undefined);
  assert.ok(lastInput.package.trajectory.summaries.length >= 1);
  assert.equal(
    lastInput.package.trajectory.summaries.at(-1),
    'first stage: six taps, state unchanged',
  );
  assert.equal(lastInput.package.trajectory.steps.length, 2);

  const summarizeEvents = eventsOfType(harness.recorded.events, 'model.called').filter(
    (event) => event.purpose === 'summarize',
  );
  assert.ok(summarizeEvents.length >= 1);
  assert.ok(summarizeEvents.every((event) => event.outcome === 'ok'));
  assert.ok(harness.recorded.modelCalls.some((call) => call.purpose === 'summarize'));
});

test('a failed summary never fabricates text; the deterministic window still applies', async () => {
  const model = new FakeModel([...tapScript(6), { kind: 'action', action: doneAction() }], {
    summary: { error: new CapyAgentError(ERROR.MODEL_REQUEST_FAILED, 'endpoint refused') },
  });
  const harness = makeHarness({ assertionsPass: goalAfter(model, 6) });
  const result = await run(harness, makeRequest(), model, {
    trajectoryLimit: 2,
    summaryEverySteps: 2,
  });

  assert.equal(result.terminal, 'Done');
  assert.ok(model.summarizeCalls >= 1);
  for (const input of model.inputs) {
    assert.deepEqual(input.package.trajectory.summaries, []);
  }
  assert.equal(model.inputs.at(-1)?.package.trajectory.steps.length, 2);

  const summarizeEvents = eventsOfType(harness.recorded.events, 'model.called').filter(
    (event) => event.purpose === 'summarize',
  );
  assert.equal(summarizeEvents[0]?.outcome, 'request_failed');
  assert.equal(
    harness.recorded.modelCalls.some((call) => call.purpose === 'summarize'),
    false,
    'a failed summary has no usage to record',
  );
});

test('a degraded (empty) summary also falls back to the deterministic window', async () => {
  const model = new FakeModel([...tapScript(4), { kind: 'action', action: doneAction() }], {
    summary: { text: '', degraded: true },
  });
  const harness = makeHarness({ assertionsPass: goalAfter(model, 4) });
  const result = await run(harness, makeRequest(), model, {
    trajectoryLimit: 2,
    summaryEverySteps: 1,
  });

  assert.equal(result.terminal, 'Done');
  assert.ok(model.summarizeCalls >= 1);
  assert.deepEqual(model.inputs.at(-1)?.package.trajectory.summaries, []);
  assert.equal(model.inputs.at(-1)?.package.trajectory.steps.length, 2);
});

test('cache and token estimates reach the call event and the trace record', async () => {
  const cache = { mode: 'prompt_cache_key' as const, status: 'hit' as const };
  const estimate = { inputTokens: 900, rawInputTokens: 1000, factor: 0.9 };
  const model = new FakeModel([{ kind: 'action', action: doneAction() }], { cache, estimate });
  const harness = makeHarness({ assertionsPass: () => true });
  const result = await run(harness, makeRequest(), model);

  assert.equal(result.terminal, 'Done');
  const called = eventsOfType(harness.recorded.events, 'model.called').find(
    (event) => event.purpose === 'act',
  );
  assert.deepEqual(called?.cache, cache);
  assert.deepEqual(called?.estimate, estimate);
  assert.deepEqual(harness.recorded.modelCalls[0]?.cache, cache);
  assert.equal(harness.recorded.modelCalls[0]?.estimatedInputTokens, 900);
});

test('consecutive identical trajectory lines fold into one entry with a repeat count', async () => {
  const identical = tapAction(0.5, 0.5);
  const model = new FakeModel([
    { kind: 'action', action: identical },
    { kind: 'action', action: identical },
    { kind: 'action', action: identical },
    { kind: 'action', action: doneAction() },
  ]);
  const harness = makeHarness({ assertionsPass: goalAfter(model, 3) });
  const result = await run(harness, makeRequest(), model, { trajectoryLimit: 8 });

  assert.equal(result.terminal, 'Done');
  const thirdInput = model.inputs[2];
  assert.ok(thirdInput !== undefined);
  assert.equal(thirdInput.package.trajectory.steps.length, 1);
  assert.equal(thirdInput.package.trajectory.steps[0]?.repeatCount, 3);
});
