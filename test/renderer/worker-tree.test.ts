import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import type { WorkerNode } from '../../src/contracts/worker.js';
import { RunCard } from '../../src/renderer/components/RunCard.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { applyRunEvent } from '../../src/renderer/state/apply-run-event.js';
import { deriveRunCard, initialRunView } from '../../src/renderer/state/stores.js';
import { byText, clickElement, renderUi } from './dom.js';

const START = '2026-12-11T10:00:00.000Z';

function workerNode(overrides: Partial<WorkerNode> = {}): WorkerNode {
  return {
    agentId: 'worker-1',
    runId: 'run-workers',
    parentAgentId: 'main',
    rootAgentId: 'main',
    role: 'operate',
    depth: 1,
    status: 'running',
    cost: { stepsUsed: 1, tokensUsed: 40, costUsd: 0.02, durationMs: 120 },
    evidenceRefs: [{ traceId: 'trace-1', stepId: 'worker-step-1' }],
    attemptIds: ['attempt-1'],
    unresolved: [],
    summary: 'tapping the granted window',
    createdAt: START,
    endedAt: null,
    traceId: 'trace:run-workers/main/worker-1',
    parentTraceId: 'trace:run-workers/main',
    ...overrides,
  };
}

test('worker.updated projects into the run card worker tree without moving the run phase', () => {
  const node = workerNode({ status: 'completed', endedAt: START });
  const outcome = applyRunEvent(initialRunView('run-workers'), {
    seq: 1,
    event: {
      type: 'worker.updated',
      runId: 'run-workers',
      stepId: '',
      state: 'Acting',
      timestamp: START,
      worker: node,
    },
  });
  assert.equal(outcome.kind, 'applied');
  if (outcome.kind !== 'applied') return;
  assert.equal(outcome.state.phase, 'Idle');
  const card = deriveRunCard(outcome.state);
  assert.equal(card.workers?.length, 1);
  assert.equal(card.workers?.[0]?.agentId, 'worker-1');
  assert.equal(card.workers?.[0]?.status, 'completed');
});

test('RunCard renders role, recorded usage, evidence, and cancel for a running worker', async () => {
  const run = {
    ...initialRunView('run-workers'),
    mode: 'explore' as const,
    phase: 'Acting' as const,
    barIndex: 3,
    workers: { 'worker-1': workerNode() },
  };
  const cancelled: string[] = [];
  const mounted = await renderUi(
    createElement(RunCard, {
      view: deriveRunCard(run),
      stepLabel: undefined,
      expanded: false,
      onToggleEvidence: () => undefined,
      onStop: () => undefined,
      onPause: () => undefined,
      onResume: () => undefined,
      onRebuild: () => undefined,
      onInterrupt: () => undefined,
      onCancelWorker: (agentId) => cancelled.push(agentId),
    }),
  );
  try {
    const tree = mounted.container.querySelector('[data-worker-tree="true"]');
    assert.ok(tree !== null, 'worker tree should render');
    assert.match(tree.textContent ?? '', /操作/);
    assert.match(tree.textContent ?? '', /运行中/);
    assert.match(tree.textContent ?? '', /步骤 1 · tokens 40/);
    assert.doesNotMatch(tree.textContent ?? '', /步骤 1\//);
    assert.match(tree.textContent ?? '', /证据 1/);
    await clickElement(byText(T.runCard.cancelWorker));
    assert.deepEqual(cancelled, ['worker-1']);
  } finally {
    await mounted.unmount();
  }
});
