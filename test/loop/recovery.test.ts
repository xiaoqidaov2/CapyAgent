import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRecovery, RecoveryTracker } from '../../src/core/loop/control.js';
import { RunController } from '../../src/core/loop/controller.js';
import type { LoopResult } from '../../src/core/loop/loop.js';

test('classifyRecovery enforces semantic replan, not_sent proof, sent postcondition and unknown pause', () => {
  assert.deepEqual(classifyRecovery({ classification: 'verified' }), { kind: 'done' });

  const replan = classifyRecovery({ classification: 'semantically_invalid', detail: 'bad_region' });
  assert.equal(replan.kind, 'replan');
  if (replan.kind === 'replan') {
    assert.equal(replan.classification, 'semantically_invalid');
    assert.equal(replan.detail, 'bad_region');
  }
  const replanAgain = classifyRecovery({
    classification: 'semantically_invalid',
    detail: 'bad_region',
    replans: 1,
  });
  assert.equal(replanAgain.kind, 'stop');

  const unprovenNotSent = classifyRecovery({
    classification: 'not_sent',
    provablyNotDispatched: false,
  });
  assert.equal(unprovenNotSent.kind, 'pause_unknown');
  if (unprovenNotSent.kind === 'pause_unknown') assert.equal(unprovenNotSent.pending, true);

  const retryOnce = classifyRecovery({
    classification: 'not_sent',
    provablyNotDispatched: true,
  });
  assert.equal(retryOnce.kind, 'retry_once');
  if (retryOnce.kind === 'retry_once') {
    assert.equal(retryOnce.requireReobserve, true);
    assert.equal(retryOnce.requireReauthorize, true);
  }
  const retryAgain = classifyRecovery({
    classification: 'not_sent',
    provablyNotDispatched: true,
    retries: 1,
  });
  assert.equal(retryAgain.kind, 'stop');

  const sent = classifyRecovery({ classification: 'sent', detail: 'no post' });
  assert.equal(sent.kind, 'check_postcondition');
  const sentPassed = classifyRecovery({
    classification: 'sent',
    postconditionChecked: true,
    postconditionPassed: true,
  });
  assert.equal(sentPassed.kind, 'done');
  const sentFailed = classifyRecovery({
    classification: 'sent',
    postconditionChecked: true,
    postconditionPassed: false,
  });
  assert.equal(sentFailed.kind, 'stop');

  const unknown = classifyRecovery({ classification: 'unknown' });
  assert.equal(unknown.kind, 'pause_unknown');
  if (unknown.kind === 'pause_unknown') {
    assert.equal(unknown.pending, true);
    assert.equal(unknown.classification, 'unknown');
  }
  assert.equal(classifyRecovery({ classification: 'denied' }).kind, 'stop');
  assert.equal(classifyRecovery({ classification: 'cancelled' }).kind, 'stop');
});

test('RecoveryTracker spends one replan and one not_sent retry, and freezes while unknown is pending', () => {
  const tracker = new RecoveryTracker();
  assert.equal(tracker.paused, false);
  assert.equal(
    tracker.plan('tap-on-settings', {
      classification: 'semantically_invalid',
      detail: 'anchor missing',
    }).kind,
    'replan',
  );
  assert.equal(
    tracker.plan('tap-on-settings', {
      classification: 'semantically_invalid',
      detail: 'anchor missing',
    }).kind,
    'stop',
  );

  assert.equal(
    tracker.plan('key-enter', {
      classification: 'not_sent',
      provablyNotDispatched: true,
    }).kind,
    'retry_once',
  );
  assert.equal(
    tracker.plan('key-enter', {
      classification: 'not_sent',
      provablyNotDispatched: true,
    }).kind,
    'stop',
  );

  const paused = tracker.plan('unknown-action', { classification: 'unknown', detail: 'timeout' });
  assert.equal(paused.kind, 'pause_unknown');
  assert.equal(tracker.paused, true);
  // No other dispatch may be planned while an unknown effect needs investigation.
  assert.equal(tracker.plan('other-action', { classification: 'verified' }).kind, 'pause_unknown');
  const stillPaused = tracker.plan('other-action', {
    classification: 'not_sent',
    provablyNotDispatched: true,
  });
  assert.equal(stillPaused.kind, 'pause_unknown');
  tracker.clearPending();
  assert.equal(tracker.paused, false);
});

test('RunController releases resources on success, failure and cancellation', async () => {
  const outcomes: Array<{ runId: string; aborted: boolean; kind: string }> = [];
  let releaseGate: (() => void) | undefined;
  const run = (mode: 'ok' | 'fail' | 'wait'): RunController =>
    new RunController({
      clock: { now: () => 1_000 },
      run: async ({ options }) => {
        if (mode === 'fail') throw new Error('boom');
        if (mode === 'wait') {
          await new Promise<void>((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          });
        }
        return {
          runId: 'run-x',
          terminal: 'Done',
          modelCalls: 0,
          steps: 0,
        } as unknown as LoopResult;
      },
      releaseResources: async ({ runId, aborted, result, error }) => {
        outcomes.push({
          runId,
          aborted,
          kind: result !== undefined ? 'result' : error !== undefined ? 'error' : 'empty',
        });
        if (runId === 'run-slow') {
          await new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
        }
      },
    });

  const ok = run('ok');
  const okHandle = ok.start({
    request: {} as never,
    options: { signal: new AbortController().signal, runId: 'run-ok' },
  });
  await okHandle.done;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ok.busy, false);
  assert.equal(outcomes.at(-1)?.kind, 'result');
  assert.equal(outcomes.at(-1)?.runId, 'run-ok');

  const failing = run('fail');
  const failHandle = failing.start({
    request: {} as never,
    options: { signal: new AbortController().signal, runId: 'run-fail' },
  });
  await assert.rejects(failHandle.done, /boom/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failing.busy, false);
  assert.equal(outcomes.at(-1)?.kind, 'error');

  const waiting = run('wait');
  const waitHandle = waiting.start({
    request: {} as never,
    options: { signal: new AbortController().signal, runId: 'run-slow' },
  });
  waitHandle.cancel();
  await assert.rejects(waitHandle.done, /aborted/);
  await Promise.resolve();
  // The lock stays held until async cleanup finishes, then clears even on abort.
  assert.equal(waiting.busy, true);
  assert.equal(outcomes.at(-1)?.aborted, true);
  releaseGate?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waiting.busy, false);
});
