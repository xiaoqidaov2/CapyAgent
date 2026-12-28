import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapyAgentError } from '../../src/contracts/errors.js';
import type { Workflow } from '../../src/contracts/workflow.js';
import { WorkflowReplaySource } from '../../src/core/workflow/replay.js';
import { makeFrame, makeRequest } from '../loop/fixtures.js';
import { clickStep, makeAssertions, makeStep, makeWorkflow, WORKFLOW_REF } from './support.js';

/**
 * TRD §5.1 `repeat`: the body runs exactly `maxIterations` times, in order, and an
 * `abort` inside the body propagates outward immediately (§5.1 `repeat` row).
 */

const FRAME = makeFrame(1);

function sourceFor(workflow: Workflow) {
  const { evaluator } = makeAssertions(() => true);
  return new WorkflowReplaySource({
    workflow,
    request: makeRequest({ mode: 'rerun', workflowRef: WORKFLOW_REF }),
    assertions: evaluator,
    frame: () => FRAME,
    signal: new AbortController().signal,
  });
}

/** Pulls the plan's actions until it reports the goal was never reached. */
async function drain(source: WorkflowReplaySource): Promise<string[]> {
  const kinds: string[] = [];
  await assert.rejects(async () => {
    for (;;) {
      const decision = await source.next();
      if (decision === undefined) break;
      kinds.push(decision.action.kind);
    }
  }, /without reaching the goal/);
  return kinds;
}

test('a repeat expands its body exactly maxIterations times', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'loop',
        action: {
          kind: 'repeat',
          maxIterations: 3,
          body: [clickStep('hit'), clickStep('confirm')],
        },
      }),
    ],
  });
  const source = sourceFor(workflow);

  const kinds = await drain(source);

  assert.deepEqual(kinds, ['tap', 'tap', 'tap', 'tap', 'tap', 'tap']);
  assert.deepEqual(source.report.executedStepIds, [
    'hit',
    'confirm',
    'hit',
    'confirm',
    'hit',
    'confirm',
  ]);
  assert.deepEqual(source.report.repeats, [{ stepId: 'loop', iterations: 3 }]);
  assert.equal(source.report.actions, 6);
});

test('a repeat of one iteration runs its body once, not zero times', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'loop',
        action: { kind: 'repeat', maxIterations: 1, body: [clickStep('once')] },
      }),
    ],
  });
  const source = sourceFor(workflow);

  const kinds = await drain(source);
  assert.deepEqual(kinds, ['tap']);
  assert.deepEqual(source.report.executedStepIds, ['once']);
});

test('an abort inside a repeat body stops the plan on the first iteration', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'loop',
        action: {
          kind: 'repeat',
          maxIterations: 5,
          body: [
            clickStep('hit'),
            makeStep({
              stepId: 'bail',
              action: { kind: 'abort', reasonCode: 'out_of_retries', message: 'give up' },
              sideEffect: 'readOnly',
            }),
          ],
        },
      }),
    ],
  });
  const source = sourceFor(workflow);

  const first = await source.next();
  assert.equal(first?.action.kind, 'tap');
  await assert.rejects(
    async () => source.next(),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.match(error.message, /out_of_retries/);
      return true;
    },
  );
  assert.deepEqual(source.report.executedStepIds, ['hit']);
  assert.deepEqual(source.report.abort, {
    stepId: 'bail',
    reasonCode: 'out_of_retries',
    message: 'give up',
  });
});

test('steps after a repeat still run once the body is exhausted', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'loop',
        action: { kind: 'repeat', maxIterations: 2, body: [clickStep('hit')] },
      }),
      clickStep('after'),
    ],
  });
  const source = sourceFor(workflow);

  const kinds = await drain(source);
  assert.equal(kinds.length, 3);
  assert.deepEqual(source.report.executedStepIds, ['hit', 'hit', 'after']);
});
