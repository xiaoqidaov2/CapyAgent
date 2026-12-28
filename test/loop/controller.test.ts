import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { CancelStepResult, Correction, RunRequest } from '../../src/contracts/run.js';
import {
  classifyCancelBoundary,
  type LoopRunner,
  RunController,
  type RunControlState,
} from '../../src/core/loop/controller.js';
import type { LoopResult, LoopRunOptions } from '../../src/core/loop/loop.js';

/**
 * F-19（纠正/取消三边界）与 F-42（调度与手动启动同时发生）。
 *
 * 边界判定在 `LoopControl` 里，按运行回填的状态计算；锁与句柄在
 * `RunController` 里。这里用注入的 runner 替身，不启动真实设备与模型。
 */

const START = Date.UTC(2026, 11, 8, 7, 30, 0);

function state(overrides: Partial<RunControlState> = {}): RunControlState {
  return {
    inputSent: () => false,
    waiting: () => false,
    sideEffect: () => 'readOnly',
    ...overrides,
  };
}

function request(): RunRequest {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    mode: 'rerun',
    goal: { text: 'collect daily reward', taskGoalType: 'daily' },
    workflowRef: { id: 'wf-1', version: '1.0.0', contentHash: 'b'.repeat(64) },
    gameProfileRef: { id: 'mock-game', version: '1.0.0', contentHash: 'a'.repeat(64) },
    windowBindingId: 'binding-1',
    params: {},
    goalAssertions: [
      {
        kind: 'pixel',
        mode: 'point',
        color: '#ffffff',
        region: { x: 0, y: 0, width: 1, height: 1 },
        point: { x: 0.5, y: 0.5 },
      },
    ],
    authorizationRefs: [],
  };
}

function options(signal = new AbortController().signal): LoopRunOptions {
  return { signal, runId: 'run-1' };
}

function result(overrides: Partial<LoopResult> = {}): LoopResult {
  return {
    runId: 'run-1',
    terminal: 'Done',
    modelCalls: 0,
    steps: 1,
    budget: {
      stepsUsed: 1,
      durationMs: 0,
      tokensUsed: 0,
      costUsed: null,
    },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    pendingSideEffects: [],
    ...overrides,
  } as LoopResult;
}

function controller(run: LoopRunner = async () => result()): RunController {
  return new RunController({ run, clock: { now: () => START } });
}

/* ---------------------------------------------------- F-19: 三边界判定 */

test('F-19: boundary A — no input sent cancels the step before Acting', () => {
  const outcome = classifyCancelBoundary(state({ inputSent: () => false }), { immediate: false });
  assert.equal(outcome, 'cancelled_before_input');
});

test('F-19: boundary B — waiting ends the wait instead of cancelling', () => {
  const outcome = classifyCancelBoundary(state({ inputSent: () => false, waiting: () => true }), {
    immediate: true,
  });
  assert.equal(outcome, 'wait_ended');
});

test('F-19: boundary C — input already sent defers to the verify boundary', () => {
  const outcome = classifyCancelBoundary(
    state({ inputSent: () => true, sideEffect: () => 'reversible' }),
    { immediate: true },
  );
  assert.equal(outcome, 'deferred_to_verify_boundary');
});

test('F-19: an immediate cancel of a sent dangerous step needs confirmation', () => {
  const outcome = classifyCancelBoundary(
    state({ inputSent: () => true, sideEffect: () => 'dangerous' }),
    { immediate: true },
  );
  assert.equal(outcome, 'interrupted_pending_confirmation');
});

test('F-19: an immediate cancel of a sent irreversible step needs confirmation', () => {
  const outcome = classifyCancelBoundary(
    state({ inputSent: () => true, sideEffect: () => 'irreversible' }),
    { immediate: true },
  );
  assert.equal(outcome, 'interrupted_pending_confirmation');
});

test('F-19: a non-immediate cancel of a sent dangerous step only defers', () => {
  // 不要求立即中断时，默认行为是等断言或超时，不进入待确认。
  const outcome = classifyCancelBoundary(
    state({ inputSent: () => true, sideEffect: () => 'dangerous' }),
    { immediate: false },
  );
  assert.equal(outcome, 'deferred_to_verify_boundary');
});

test('F-19: every boundary result is one of the four registered values', () => {
  const registered: readonly CancelStepResult[] = [
    'cancelled_before_input',
    'wait_ended',
    'deferred_to_verify_boundary',
    'interrupted_pending_confirmation',
  ];
  const cases: Array<[Partial<RunControlState>, boolean]> = [
    [{ inputSent: () => false }, false],
    [{ inputSent: () => false, waiting: () => true }, true],
    [{ inputSent: () => true, sideEffect: () => 'readOnly' }, false],
    [{ inputSent: () => true, sideEffect: () => 'dangerous' }, true],
  ];
  for (const [patch, immediate] of cases) {
    const outcome = classifyCancelBoundary(state(patch), { immediate });
    assert.ok(registered.includes(outcome), `unregistered result: ${outcome}`);
  }
});

test('F-19: cancelling a step with no active run is a no-op that sends nothing', async () => {
  const run = controller();
  assert.equal(await run.cancelStep({ immediate: true }), 'cancelled_before_input');
  assert.equal(run.busy, false);
});

/* ------------------------------------- F-19: 纠正注入与已发输入的关系 */

test('F-19: a correction is visible to the run on its next decision and never retracts input', async () => {
  let seen: Correction | undefined;
  let channelReads = 0;

  const run: LoopRunner = async ({ control }) => {
    await Promise.resolve();
    seen = control.pendingCorrection();
    channelReads += 1;
    return result();
  };

  const control = controller(run);
  const handle = control.start({ request: request(), options: options() });

  handle.correct({ text: '先不要领限时奖励', applyAt: 'nextDecision' });
  await handle.done;

  assert.equal(channelReads, 1);
  assert.equal(seen?.text, '先不要领限时奖励');
  assert.equal(seen?.applyAt, 'nextDecision');
});

test('F-19: correcting with no active run reports false instead of throwing', () => {
  const control = controller();
  assert.equal(control.correct({ text: 'x', applyAt: 'nextDecision' }), false);
});

/* -------------------------------------------- F-19: pause / resume 句柄 */

test('F-19: pause and resume reach the run control', async () => {
  let sawPause = false;
  const run: LoopRunner = async ({ control }) => {
    control.pause();
    sawPause = control.pauseRequested();
    control.resume();
    await control.whenResumed(new AbortController().signal);
    return result();
  };
  const control = controller(run);
  const handle = control.start({ request: request(), options: options() });
  handle.pause();
  handle.resume();
  await handle.done;
  assert.equal(sawPause, true);
});

/* ---------------------------------------- F-42: 单活跃运行与并发拒绝 */

test('F-42: a second start while one run is active is rejected with RUN_ALREADY_ACTIVE', async () => {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();

  const run: LoopRunner = async () => {
    await gate;
    return result();
  };

  const control = controller(run);
  const first = control.start({ request: request(), options: options() });

  assert.throws(
    () => control.start({ request: request(), options: options() }),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.equal(error.code, ERROR.RUN_ALREADY_ACTIVE);
      return true;
    },
  );

  assert.equal(control.busy, true);
  assert.equal(control.activeRunId, 'run-1');

  release();
  await first.done;
  assert.equal(control.busy, false, 'the lock must be released when the run ends');
});

test('F-42: the lock is released even when the run fails', async () => {
  const run: LoopRunner = async () => {
    throw new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, 'window gone');
  };
  const control = controller(run);
  const handle = control.start({ request: request(), options: options() });

  await assert.rejects(handle.done);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(control.busy, false);
});

test('F-42: after a run ends a new one can start', async () => {
  let calls = 0;
  const run: LoopRunner = async () => {
    calls += 1;
    return result();
  };
  const control = controller(run);

  const first = control.start({ request: request(), options: options() });
  await first.done;
  const second = control.start({ request: request(), options: options() });
  await second.done;

  assert.equal(calls, 2);
});

test('F-42: cancelling the whole run aborts the signal the loop was given', async () => {
  let observed: AbortSignal | undefined;
  let aborted = false;

  const run: LoopRunner = async ({ options: runOptions }) => {
    observed = runOptions.signal;
    if (runOptions.signal.aborted) {
      aborted = true;
    } else {
      const abortedOnce = Promise.withResolvers<void>();
      runOptions.signal.addEventListener('abort', () => {
        aborted = true;
        abortedOnce.resolve();
      });
      await abortedOnce.promise;
    }
    return result({ terminal: 'Aborted' });
  };

  const control = controller(run);
  const handle = control.start({ request: request(), options: options() });

  control.cancel();
  await handle.done;

  assert.equal(aborted, true);
  assert.equal(observed?.aborted, true);
});

test('F-42: the controller owns the abort signal instead of borrowing the caller one', async () => {
  let seen: AbortSignal | undefined;
  const run: LoopRunner = async ({ options: runOptions }) => {
    seen = runOptions.signal;
    return result();
  };
  const callerSignal = new AbortController().signal;
  const control = controller(run);
  const handle = control.start({
    request: request(),
    options: options(callerSignal),
  });
  await handle.done;

  assert.notEqual(seen, callerSignal, 'the controller must wrap the signal so cancel() works');
});
