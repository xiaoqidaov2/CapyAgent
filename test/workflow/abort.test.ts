import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { Workflow } from '../../src/contracts/workflow.js';
import { WorkflowReplaySource } from '../../src/core/workflow/replay.js';
import { runWorkflowReplay, type WorkflowReplayDeps } from '../../src/core/workflow/runner.js';
import { makeFrame, makeHarness, makeObserver, makeRequest } from '../loop/fixtures.js';
import {
  clickStep,
  labelAssertion,
  makeAssertions,
  makeStep,
  makeWorkflow,
  WORKFLOW_REF,
} from './support.js';

/**
 * TRD §5.1 `abort`: a controlled stop with a reason code. The plan ends at the
 * abort step; the run must not report `Done`, and the reason code must survive
 * into the run's result rather than being flattened into a generic failure.
 */

const FRAME = makeFrame(1);

function abortWorkflow(): Workflow {
  return makeWorkflow({
    steps: [
      clickStep('open-panel'),
      makeStep({
        stepId: 'bail',
        name: 'stop the run',
        action: {
          kind: 'abort',
          reasonCode: 'entry_assertion_missing',
          message: 'menu never opened',
        },
        sideEffect: 'readOnly',
      }),
      clickStep('never-reached'),
    ],
  });
}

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

test('an abort step ends the plan with its reason code and message', async () => {
  const source = sourceFor(abortWorkflow());

  await source.next();
  await assert.rejects(
    async () => source.next(),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.equal(error.code, ERROR.WORKFLOW_ASSERTION_FAILED);
      assert.match(error.message, /entry_assertion_missing/);
      assert.match(error.message, /menu never opened/);
      return true;
    },
  );

  assert.deepEqual(source.report.abort, {
    stepId: 'bail',
    reasonCode: 'entry_assertion_missing',
    message: 'menu never opened',
  });
  // Steps after the abort are never planned, so they never emit an action.
  assert.deepEqual(source.report.executedStepIds, ['open-panel']);
});

test('a rerun that hits an abort does not reach Done and keeps the reason code', async () => {
  // The goal never holds: the run must stop at the abort, not claim success.
  const harness = makeHarness({
    assertionsPass: (assertions) =>
      assertions.every((item) => item.kind === 'template' && item.templateId !== 'goal'),
  });
  const workflow = abortWorkflow();

  const result = await runWorkflowReplay(
    {
      ports: harness.ports,
      device: harness.device,
      observer: makeObserver() as unknown as WorkflowReplayDeps['observer'],
    },
    {
      workflow,
      workflowRef: WORKFLOW_REF,
      sessionId: 'session-rerun',
      windowBindingId: 'binding-1',
      gameProfileRef: { id: 'game', version: '1.0.0', contentHash: WORKFLOW_REF.contentHash },
    },
    { signal: new AbortController().signal },
  );

  assert.equal(result.run.terminal, 'Failed');
  assert.equal(result.run.modelCalls, 0);
  assert.match(result.run.reason ?? '', /entry_assertion_missing/);
  assert.deepEqual(result.replay.abort, {
    stepId: 'bail',
    reasonCode: 'entry_assertion_missing',
    message: 'menu never opened',
  });
  // One click landed; the step after the abort never did.
  assert.equal(harness.device.clicks.length, 1);
});

test('an abort step declares no action, so it never dispatches input', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'bail',
        action: { kind: 'abort', reasonCode: 'readonly_guard', message: 'window drifted' },
        sideEffect: 'readOnly',
      }),
    ],
  });
  const source = sourceFor(workflow);

  await assert.rejects(async () => source.next(), /readonly_guard/);
  assert.equal(source.report.actions, 0);
  assert.deepEqual(source.report.executedStepIds, []);
});

test('an abort inside a branch case is reached only when that case is taken', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'route',
        action: {
          kind: 'branch',
          cases: [
            {
              caseId: 'bail-out',
              when: [labelAssertion('blocked')],
              steps: [
                makeStep({
                  stepId: 'bail',
                  action: { kind: 'abort', reasonCode: 'blocked_by_dialog', message: 'modal open' },
                  sideEffect: 'readOnly',
                }),
              ],
            },
            { caseId: 'go', when: [labelAssertion('clear')], steps: [clickStep('proceed')] },
          ],
          defaultCaseId: 'go',
        },
      }),
    ],
  });

  const { evaluator } = makeAssertions((labels) =>
    labels.every((label) => label === 'clear' || label === 'pre' || label === 'post'),
  );
  const source = new WorkflowReplaySource({
    workflow,
    request: makeRequest({ mode: 'rerun', workflowRef: WORKFLOW_REF }),
    assertions: evaluator,
    frame: () => FRAME,
    signal: new AbortController().signal,
  });

  const decision = await source.next();
  assert.equal(decision?.action.kind, 'tap');
  assert.deepEqual(source.report.executedStepIds, ['proceed']);
  assert.equal(source.report.abort, undefined);
});
