import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapyAgentError } from '../../src/contracts/errors.js';
import type { Workflow, WorkflowStep } from '../../src/contracts/workflow.js';
import { DEFAULT_BACKOFF_POLICY } from '../../src/contracts/workflow.js';
import { backoffDelay, WorkflowReplaySource } from '../../src/core/workflow/replay.js';
import { makeFrame, makeRequest } from '../loop/fixtures.js';
import {
  clickStep,
  labelAssertion,
  makeAssertions,
  makeStep,
  makeWorkflow,
  WORKFLOW_REF,
} from './support.js';

/**
 * TRD §5.1 / §4.10A failure handling. A failed postcondition follows the step's
 * `onFailure` policy, and a retry is realized as a declared `backoff` wait so the
 * loop re-observes and re-guards before dispatching again — never a second
 * back-to-back dispatch of the same input.
 */

const FRAME = makeFrame(1);

function sourceFor(workflow: Workflow, passing: (labels: string[]) => boolean) {
  const { evaluator, calls } = makeAssertions(passing);
  const source = new WorkflowReplaySource({
    workflow,
    request: makeRequest({ mode: 'rerun', workflowRef: WORKFLOW_REF }),
    assertions: evaluator,
    frame: () => FRAME,
    signal: new AbortController().signal,
  });
  return { source, calls };
}

function flakyStep(overrides: Partial<WorkflowStep>): WorkflowStep {
  return makeStep({
    stepId: 'flaky',
    action: { kind: 'click', target: { strategy: 'normalized', x: 0.4, y: 0.4 } },
    preconditions: [labelAssertion('pre')],
    postconditions: [labelAssertion('post')],
    ...overrides,
  });
}

test('onFailure=stop ends the plan when a postcondition fails', async () => {
  const workflow = makeWorkflow({ steps: [flakyStep({ onFailure: 'stop' })] });
  const { source } = sourceFor(workflow, (labels) => labels.includes('pre'));

  await source.next();
  await assert.rejects(
    async () => source.next(),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.match(error.message, /failed its postcondition/);
      return true;
    },
  );
  assert.deepEqual(source.report.failures, [
    { stepId: 'flaky', stage: 'postcondition', policy: 'stop' },
  ]);
});

test('onFailure=retry emits a backoff wait, then retries the action after re-checking', async () => {
  const workflow = makeWorkflow({
    steps: [flakyStep({ onFailure: 'retry', maxRetries: 2 })],
  });
  let attempt = 0;
  // The postcondition holds only on the second attempt.
  const { source } = sourceFor(workflow, (labels) => {
    if (labels.includes('post')) {
      attempt += 1;
      return attempt >= 2;
    }
    return true;
  });

  const first = await source.next();
  assert.equal(first?.action.kind, 'tap');

  const backoff = await source.next();
  assert.equal(backoff?.action.kind, 'wait');
  assert.equal(backoff?.action.kind === 'wait' ? backoff.action.timeoutMs : undefined, 500);

  const retried = await source.next();
  assert.equal(retried?.action.kind, 'tap');
  assert.deepEqual(source.report.executedStepIds, ['flaky', 'flaky']);
  assert.deepEqual(source.report.retries, [{ stepId: 'flaky', attempt: 1, delayMs: 500 }]);
  // The wait's own postconditions are the step's preconditions, so the retried
  // action is decided against a fresh observation of the guard's conditions.
  assert.deepEqual(source.report.failures, [
    { stepId: 'flaky', stage: 'postcondition', policy: 'retry' },
  ]);
});

test('a retry stops once maxRetries is exhausted', async () => {
  const workflow = makeWorkflow({ steps: [flakyStep({ onFailure: 'retry', maxRetries: 1 })] });
  const { source } = sourceFor(workflow, (labels) => labels.includes('pre'));

  // tap → backoff wait → tap again → postcondition fails once more → exhausted.
  assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal((await source.next())?.action.kind, 'wait');
  assert.equal((await source.next())?.action.kind, 'tap');
  await assert.rejects(
    async () => source.next(),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.match(error.message, /exhausted 1 retries/);
      return true;
    },
  );
  assert.deepEqual(source.report.retries, [{ stepId: 'flaky', attempt: 1, delayMs: 500 }]);
  assert.equal(source.report.actions, 3);
});

test('onFailure=skip moves past a failed step without an action for it', async () => {
  const workflow = makeWorkflow({
    steps: [flakyStep({ onFailure: 'skip' }), clickStep('after')],
  });
  const { source } = sourceFor(
    workflow,
    (labels) => labels.includes('pre') && !labels.includes('post'),
  );

  // The first step's precondition holds, so its action runs; its postcondition
  // fails and `skip` moves on to the next step.
  assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal((await source.next())?.action.kind, 'tap');
  assert.deepEqual(source.report.executedStepIds, ['flaky', 'after']);
  assert.deepEqual(source.report.failures, [
    { stepId: 'flaky', stage: 'postcondition', policy: 'skip' },
  ]);
});

test('onFailure=branch runs the failure handler instead of the failed step', async () => {
  const workflow = makeWorkflow({
    steps: [
      flakyStep({
        onFailure: 'branch',
        failureHandler: [clickStep('recover')],
      }),
    ],
  });
  const { source } = sourceFor(
    workflow,
    (labels) => labels.includes('pre') && !labels.includes('post'),
  );

  await source.next();
  const recovery = await source.next();
  assert.equal(recovery?.action.kind, 'tap');
  assert.deepEqual(source.report.executedStepIds, ['flaky', 'recover']);
  assert.deepEqual(source.report.failures, [
    { stepId: 'flaky', stage: 'postcondition', policy: 'branch' },
  ]);
});

test('a failed precondition follows the same policy table', async () => {
  const workflow = makeWorkflow({
    steps: [
      flakyStep({ onFailure: 'skip' }),
      clickStep('after', {
        preconditions: [labelAssertion('after-pre')],
        postconditions: [labelAssertion('post')],
      }),
    ],
  });
  // `pre` never holds; everything the second step checks does.
  const { source } = sourceFor(workflow, (labels) =>
    labels.every((label) => label === 'after-pre' || label === 'post'),
  );

  // The first step's precondition fails, so it emits no action at all.
  const decision = await source.next();
  assert.equal(decision?.action.kind, 'tap');
  assert.deepEqual(source.report.executedStepIds, ['after']);
  assert.deepEqual(source.report.failures, [
    { stepId: 'flaky', stage: 'precondition', policy: 'skip' },
  ]);
});

test('backoff grows by the declared factor and stops at maxMs', () => {
  assert.equal(backoffDelay(DEFAULT_BACKOFF_POLICY, 1), 500);
  assert.equal(backoffDelay(DEFAULT_BACKOFF_POLICY, 2), 1_000);
  assert.equal(backoffDelay(DEFAULT_BACKOFF_POLICY, 3), 2_000);
  assert.equal(backoffDelay(DEFAULT_BACKOFF_POLICY, 10), 8_000);
  assert.equal(backoffDelay({ baseMs: 100, factor: 1, maxMs: 100 }, 5), 100);
});
