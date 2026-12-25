import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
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

/**
 * TRD §5.1 branch semantics: cases are evaluated in declaration order against
 * the frame the run just observed; the first whose `when` all hold wins; a branch
 * with no match falls to `defaultCaseId`, and without one it is an explicit error.
 *
 * The source is driven directly here — a branch decision is one step of a plan,
 * and driving it alone shows which case was taken without a device round in
 * between.
 */

const FRAME = makeFrame(1);

function sourceFor(
  workflow: ReturnType<typeof makeWorkflow>,
  verdict: (labels: string[]) => boolean,
) {
  const { evaluator, calls } = makeAssertions(verdict);
  const source = new WorkflowReplaySource({
    workflow,
    request: makeRequest({ mode: 'rerun', workflowRef: WORKFLOW_REF }),
    assertions: evaluator,
    frame: () => FRAME,
    signal: new AbortController().signal,
  });
  return { source, calls };
}

test('a branch takes the first case whose when-assertions all hold', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'route',
        action: {
          kind: 'branch',
          cases: [
            {
              caseId: 'ready',
              when: [labelAssertion('ready')],
              steps: [clickStep('click-ready')],
            },
            {
              caseId: 'retry',
              when: [labelAssertion('retry')],
              steps: [clickStep('click-retry')],
            },
          ],
          defaultCaseId: 'retry',
        },
        onFailure: 'stop',
      }),
    ],
  });

  // Both cases hold: declaration order decides, not specificity.
  const { source } = sourceFor(workflow, (labels) =>
    labels.every(
      (label) => label === 'ready' || label === 'retry' || label === 'pre' || label === 'post',
    ),
  );
  const first = await source.next();
  assert.equal(first?.action.kind, 'tap');
  assert.deepEqual(source.report.branches, [{ stepId: 'route', caseId: 'ready' }]);
  assert.deepEqual(source.report.executedStepIds, ['click-ready']);
});

test('a branch falls back to defaultCaseId when no case holds', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'route',
        action: {
          kind: 'branch',
          cases: [
            {
              caseId: 'ready',
              when: [labelAssertion('ready')],
              steps: [clickStep('click-ready')],
            },
            {
              caseId: 'fallback',
              when: [labelAssertion('never')],
              steps: [clickStep('click-fallback')],
            },
          ],
          defaultCaseId: 'fallback',
        },
      }),
    ],
  });

  const { source } = sourceFor(workflow, (labels) =>
    labels.every((label) => label === 'pre' || label === 'post'),
  );
  const action = await source.next();
  assert.equal(action?.action.kind, 'tap');
  assert.deepEqual(source.report.branches, [{ stepId: 'route', caseId: 'fallback' }]);
  assert.deepEqual(source.report.executedStepIds, ['click-fallback']);
});

test('a branch with no match and no default is an explicit error, not a silent skip', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'route',
        action: {
          kind: 'branch',
          cases: [
            {
              caseId: 'ready',
              when: [labelAssertion('ready')],
              steps: [clickStep('click-ready')],
            },
          ],
        },
      }),
    ],
  });

  const { source } = sourceFor(workflow, () => false);
  await assert.rejects(
    async () => source.next(),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.equal(error.code, ERROR.WORKFLOW_ASSERTION_FAILED);
      assert.match(error.message, /matched no case/);
      return true;
    },
  );
  assert.deepEqual(source.report.branches, []);
  assert.equal(source.report.actions, 0);
});

test('a branch is only entered when its own preconditions hold', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'route',
        preconditions: [labelAssertion('menu-open')],
        action: {
          kind: 'branch',
          cases: [{ caseId: 'ready', when: [labelAssertion('ready')], steps: [clickStep('a')] }],
        },
        onFailure: 'stop',
      }),
    ],
  });

  const { source } = sourceFor(workflow, (labels) => labels.includes('ready'));
  await assert.rejects(
    async () => source.next(),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.match(error.message, /failed its precondition/);
      return true;
    },
  );
  assert.deepEqual(source.report.failures, [
    { stepId: 'route', stage: 'precondition', policy: 'stop' },
  ]);
});
