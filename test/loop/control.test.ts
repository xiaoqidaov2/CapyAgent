import assert from 'node:assert/strict';
import test from 'node:test';
import type { FrameRef } from '../../src/contracts/common.js';
import type { RunEvent, RunProgress, RunRequest } from '../../src/contracts/run.js';
import type { TraceStep } from '../../src/contracts/trace.js';
import type { WorkerResult } from '../../src/contracts/worker.js';
import { LoopControl } from '../../src/core/loop/control.js';
import type { LoopRunOptions } from '../../src/core/loop/loop.js';
import { runLoop } from '../../src/core/loop/loop.js';
import { TraceReplaySource } from '../../src/core/workflow/trace-replay.js';
import {
  type AssertionScript,
  doneAction,
  eventsOfType,
  FakeClock,
  FakeModel,
  makeHarness,
  makeObserver,
  makeRequest,
  stateSequence,
  tapAction,
} from './fixtures.js';

/**
 * cancelStep / pause / resume / correct / progress（TRD §4.3、§4.10A）。
 * 全部用假设备与脚本化模型，验证控制语义与事件，不启动真实窗口。
 */

/** Goal holds only once the model has taken the given number of decisions. */
function goalWhen(ready: () => boolean): AssertionScript {
  return (assertions) =>
    assertions.every((item) => {
      if (!('templateId' in item)) return false;
      return item.templateId === 'goal' ? ready() : item.templateId === 'post';
    });
}

function request(overrides: Partial<RunRequest> = {}): RunRequest {
  return makeRequest(overrides);
}

async function run(
  options: {
    model: FakeModel;
    control?: LoopControl;
    clock?: FakeClock;
    onEvent?: (event: RunEvent) => void;
    onAssert?: (call: number) => void;
    assertionsPass?: AssertionScript;
  },
  extra: Partial<LoopRunOptions> = {},
) {
  const clock = options.clock ?? new FakeClock();
  const harness = makeHarness({
    clock,
    assertionsPass: options.assertionsPass ?? goalWhen(() => options.model.calls >= 2),
    ...(options.onEvent === undefined ? {} : { onEvent: (event) => options.onEvent?.(event) }),
    ...(options.onAssert === undefined ? {} : { onAssert: options.onAssert }),
  });
  const result = await runLoop(
    {
      ports: harness.ports,
      model: options.model,
      device: harness.device,
      observer: makeObserver(),
    },
    request(),
    {
      signal: new AbortController().signal,
      ...(options.control === undefined ? {} : { control: options.control }),
      ...extra,
    },
  );
  return { result, harness };
}

test('cancelStep boundary A: the step is interrupted before any input and the run continues', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: doneAction() },
  ]);
  const control = new LoopControl();
  let boundary: string | undefined;
  const { result, harness } = await run({
    model,
    control,
    onEvent: (event) => {
      if (event.type === 'decision.ready' && boundary === undefined) {
        boundary = control.cancelStep({ immediate: false });
      }
    },
  });

  assert.equal(boundary, 'cancelled_before_input');
  assert.equal(result.terminal, 'Done');
  assert.equal(model.calls, 2, 'the run must decide again after the interrupted round');
  assert.deepEqual(harness.device.clicks, [], 'an interrupted step sends no input');
  assert.equal(result.steps, 2);
  assert.equal(harness.recorded.traceSteps[0]?.status, 'interrupted');
  assert.equal(harness.recorded.traceSteps[0]?.action.kind, 'tap');

  const interrupted = eventsOfType(harness.recorded.events, 'side_effect.interrupted');
  assert.equal(interrupted.length, 1);
  assert.equal(interrupted[0]?.boundary, 'A');
  assert.equal(interrupted[0]?.pendingSideEffect, undefined);

  const states = stateSequence(harness.recorded.events);
  assert.ok(states.includes('Guarding->Verifying'), states.join(','));
  assert.ok(states.includes('Verifying->Observing'), states.join(','));
});

test('cancelStep boundary C: a sent input finishes verification, is marked interrupted, then re-decides', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: doneAction() },
  ]);
  const control = new LoopControl();
  let boundary: string | undefined;
  const { result, harness } = await run({
    model,
    control,
    onAssert: (call) => {
      // call 1 = goal at observation, call 2 = the post-condition just evaluated.
      if (call === 2) boundary = control.cancelStep({ immediate: false });
    },
  });

  assert.equal(boundary, 'deferred_to_verify_boundary');
  assert.equal(result.terminal, 'Done');
  assert.deepEqual(harness.device.clicks, [{ x: 0.5, y: 0.5 }], 'the sent input is not retracted');
  assert.equal(harness.recorded.traceSteps[0]?.status, 'interrupted');
  assert.ok(
    harness.recorded.traceSteps[0]?.afterFrame !== undefined,
    'the after-frame is still recorded',
  );

  const interrupted = eventsOfType(harness.recorded.events, 'side_effect.interrupted');
  assert.equal(interrupted.length, 1);
  assert.equal(interrupted[0]?.boundary, 'C');
  assert.equal(interrupted[0]?.pendingSideEffect, undefined, 'reversible effects need no pending');
  assert.equal(
    eventsOfType(harness.recorded.events, 'verify.completed').length,
    2,
    'both rounds complete verification',
  );
});

test('pause/resume: pauses before dispatch, writes a checkpoint, and excluded time never counts', async () => {
  const clock = new FakeClock();
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: doneAction() },
  ]);
  const control = new LoopControl();
  const progress: RunProgress[] = [];
  const pausedOnce = Promise.withResolvers<void>();

  control.pause();
  const running = run(
    {
      model,
      control,
      clock,
      onEvent: () => undefined,
    },
    {
      onProgress: (value) => {
        progress.push(value);
        if (value.state === 'Paused') pausedOnce.resolve();
      },
    },
  );

  await pausedOnce.promise;
  assert.equal(control.snapshot()?.state, 'Paused');
  assert.equal(
    control.snapshot()?.budget.stepsUsed,
    0,
    'no step commits before the first dispatch',
  );
  clock.advance(5_000);
  control.resume();
  const { result, harness } = await running;

  assert.equal(result.terminal, 'Done');
  assert.equal(result.budget.durationMs, 0, 'paused wall-clock is excluded from duration');
  const states = stateSequence(harness.recorded.events);
  assert.ok(states.includes('Observing->Paused'), states.join(','));
  assert.ok(states.includes('Paused->Observing'), states.join(','));

  const pauseCheckpoint = harness.recorded.checkpoints.find(
    (checkpoint) => checkpoint.mode === 'explore' && checkpoint.workflowState.counters.rounds === 1,
  );
  assert.ok(pauseCheckpoint, 'pause writes a checkpoint');
  assert.equal(pauseCheckpoint?.budget.durationMs, 0);

  assert.ok(
    progress.some((value) => value.state === 'Paused'),
    'progress publishes the paused snapshot',
  );
  assert.ok(progress.some((value) => value.state === 'Observing'));
});

test('correct while paused before the first decision reaches only that decision', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: doneAction() },
  ]);
  const control = new LoopControl();
  const paused = Promise.withResolvers<void>();
  control.pause();
  const running = run(
    { model, control },
    {
      onProgress: ({ state }) => {
        if (state === 'Paused') paused.resolve();
      },
    },
  );

  await paused.promise;
  const text = '检查当前状态再操作';
  control.correct({ text, applyAt: 'nextDecision' });
  control.resume();
  const { result, harness } = await running;

  assert.equal(result.terminal, 'Done');
  assert.deepEqual(
    model.inputs.map((input) => input.lastResult?.correction),
    [text, undefined],
  );
  assert.deepEqual(
    harness.recorded.traceSteps.map((step) => step.correction),
    [text, undefined],
  );
  assert.equal(eventsOfType(harness.recorded.events, 'verify.completed')[0]?.correction, undefined);
});

test('correct during Verifying: CorrectionPending re-observes, then injects at the next decision', async () => {
  const model = new FakeModel([
    { kind: 'action', action: tapAction(0.5, 0.5) },
    { kind: 'action', action: tapAction(0.4, 0.4) },
    { kind: 'action', action: doneAction() },
  ]);
  const control = new LoopControl();
  const text = '先不要继续点，改成检查状态';
  const { result, harness } = await run({
    model,
    control,
    assertionsPass: goalWhen(() => model.calls >= 3),
    onEvent: (event) => {
      if (event.type === 'action.dispatched' && model.calls === 1) {
        control.correct({ text, applyAt: 'nextDecision' });
      }
    },
  });

  assert.equal(result.terminal, 'Done');
  const states = stateSequence(harness.recorded.events);
  const correctionAt = states.indexOf('Verifying->CorrectionPending');
  assert.notEqual(correctionAt, -1, states.join(','));
  assert.equal(states[correctionAt + 1], 'CorrectionPending->Observing');

  const verified = eventsOfType(harness.recorded.events, 'verify.completed');
  assert.deepEqual(
    verified.map((event) => event.correction),
    [text, undefined, undefined],
  );
  assert.deepEqual(
    harness.recorded.traceSteps.map((step) => step.correction),
    [undefined, text, undefined],
  );
  assert.deepEqual(
    model.inputs.map((input) => input.lastResult?.correction),
    [undefined, text, undefined],
  );
  assert.equal(
    harness.recorded.events.some(
      (event) => event.type === 'run.state' && event.from === 'Verifying' && event.to === 'Acting',
    ),
    false,
    'Verifying never jumps straight to Acting',
  );
});

test('replay from a trace follows the recorded order and never calls a model', async () => {
  const before: FrameRef = {
    sha256: 'a'.repeat(64),
    relPath: 'frames/a.png',
    width: 1280,
    height: 720,
    space: 'screenshot',
    kind: 'full',
    capturedAt: '2026-01-01T00:00:00.000Z',
  };
  const steps: TraceStep[] = [
    {
      seq: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 1,
      beforeFrame: before,
      action: {
        kind: 'tap',
        target: { strategy: 'normalized', x: 0.5, y: 0.5 },
        sideEffect: 'reversible',
        reason: 'recorded tap',
      },
      assertionResults: [],
      status: 'success',
    },
    {
      seq: 2,
      startedAt: '2026-01-01T00:00:01.000Z',
      durationMs: 1,
      beforeFrame: before,
      action: { kind: 'done', sideEffect: 'readOnly', reason: 'recorded done' },
      assertionResults: [],
      status: 'success',
    },
  ];
  const model = new FakeModel([{ kind: 'action', action: doneAction() }], {
    onAct: () => {
      throw new Error('a replay must never call a model');
    },
  });
  let decisions = 0;
  const harness = makeHarness({
    assertionsPass: goalWhen(() => decisions >= 2),
    onEvent: (event) => {
      if (event.type === 'decision.ready') decisions += 1;
    },
  });
  const result = await runLoop(
    {
      ports: harness.ports,
      model,
      device: harness.device,
      observer: makeObserver(),
      replay: new TraceReplaySource(steps, 'workflow'),
    },
    request({ mode: 'replay' }),
    { signal: new AbortController().signal },
  );

  assert.equal(result.terminal, 'Done');
  assert.equal(result.modelCalls, 0);
  assert.equal(model.calls, 0);
  assert.deepEqual(harness.device.clicks, [{ x: 0.5, y: 0.5 }]);
  assert.deepEqual(
    eventsOfType(harness.recorded.events, 'decision.ready').map((event) => event.source),
    ['workflow', 'workflow'],
  );
});

test('cancelWorker cancels a joined worker and the loop continues', async () => {
  const control = new LoopControl();
  const model = new FakeModel([
    {
      kind: 'action',
      action: {
        kind: 'joinAgent',
        agentId: 'worker-1',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'wait for worker',
      },
    },
    { kind: 'action', action: doneAction() },
  ]);
  let resolveJoin: ((result: WorkerResult) => void) | undefined;
  let joinStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    joinStarted = resolve;
  });
  const joinPromise = new Promise<WorkerResult>((resolve) => {
    resolveJoin = resolve;
  });
  const cancelled: string[] = [];
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 2) });
  const runPromise = runLoop(
    {
      ports: harness.ports,
      model,
      device: harness.device,
      observer: makeObserver(),
      workers: {
        spawnAgent: async () => {
          throw new Error('unused');
        },
        joinAgent: () => {
          joinStarted?.();
          return joinPromise;
        },
        cancelAgent: async (agentId) => {
          cancelled.push(agentId);
          resolveJoin?.({
            agentId,
            status: 'cancelled',
            summary: 'cancelled by user',
            evidenceRefs: [],
            attemptIds: [],
            unresolved: [],
          });
        },
      },
    },
    request(),
    { signal: new AbortController().signal, control },
  );
  await started;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(control.cancelWorker('worker-1'), true);
  const result = await runPromise;
  assert.equal(result.terminal, 'Done');
  assert.deepEqual(cancelled, ['worker-1']);
  assert.equal(model.calls, 2);
});
