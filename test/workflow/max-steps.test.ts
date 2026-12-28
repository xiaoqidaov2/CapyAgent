import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Workflow } from '../../src/contracts/workflow.js';
import { WorkflowReplaySource } from '../../src/core/workflow/replay.js';
import { makeFrame, makeRequest } from '../loop/fixtures.js';
import {
  clickStep,
  labelAssertion,
  makeAssertions,
  makeStep,
  makeWorkflow,
  WORKFLOW_REF,
} from './support.js';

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

test('workflow processes every expanded action beyond a thousand, including the tail', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'repeat',
        action: { kind: 'repeat', maxIterations: 1005, body: [clickStep('hit')] },
      }),
      clickStep('last'),
    ],
  });
  const source = sourceFor(workflow);
  for (let i = 0; i < 1006; i++) assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal(source.report.executedStepIds.at(-1), 'last');
  assert.equal(source.report.actions, 1006);
});

test('backoffs count as actions and do not prevent the configured retry', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'flaky',
        action: { kind: 'click', target: { strategy: 'normalized', x: 0.4, y: 0.4 } },
        preconditions: [labelAssertion('pre')],
        postconditions: [labelAssertion('post')],
        onFailure: 'retry',
        maxRetries: 3,
      }),
    ],
  });
  // Every postcondition fails, so the plan alternates action and backoff.
  const { evaluator } = makeAssertions((labels) => labels.includes('pre'));
  const source = new WorkflowReplaySource({
    workflow,
    request: makeRequest({ mode: 'rerun', workflowRef: WORKFLOW_REF }),
    assertions: evaluator,
    frame: () => FRAME,
    signal: new AbortController().signal,
  });

  assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal((await source.next())?.action.kind, 'wait');
  assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal((await source.next())?.action.kind, 'wait');
  assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal(source.report.actions, 5);
});
