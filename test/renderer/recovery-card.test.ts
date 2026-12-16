import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RunEventBatch, RunRecovery, SessionView } from '../../src/contracts/ipc.js';
import type { PendingSideEffect, RunEvent } from '../../src/contracts/run.js';
import { demoRunEvents } from '../../src/main/services/demo-fixtures.js';
import { RunCard } from '../../src/renderer/components/RunCard.js';
import {
  applyRunBatch,
  applySessionView,
  blockRunRecovery,
  type GuiAppState,
  initialAppState,
  markRunRebuilding,
  settleRunRebuilt,
} from '../../src/renderer/state/gui-reducer.js';
import {
  deriveRunCard,
  type RunViewState,
  runCardStatus,
} from '../../src/renderer/state/stores.js';

/**
 * Issue #62：进程重启后的恢复卡。
 *
 * 覆盖三件事：`session:open` 的未终止运行变成可重建卡；待确认副作用在按钮前就阻断；
 * 重建后的新分段只应用一次（Trace 续接点保留、重复批次不重复派发）。
 */

const AT = '2026-12-11T10:00:00.000Z';
const RUN_ID = 'run-1';

const PENDING: PendingSideEffect = {
  stepId: 'S12',
  actionDigest: 'digest-s12',
  sideEffect: 'dangerous',
  status: 'possibly_executed',
  confirmation: 'pending',
  recordedAt: AT,
};

function viewOf(recovery: RunRecovery | undefined): SessionView {
  return {
    session: {
      sessionId: 'ses-1',
      title: '重启后恢复',
      mode: 'explore',
      lastRun: { runId: RUN_ID, at: AT },
      updatedAt: AT,
    },
    items: [{ kind: 'user_goal', itemId: 'goal-1', text: '重启后恢复', mode: 'explore', at: AT }],
    runs: [
      {
        runId: RUN_ID,
        mode: 'explore',
        startedAt: AT,
        ...(recovery === undefined ? {} : { recovery }),
      },
    ],
    candidates: [],
  };
}

function runOf(state: GuiAppState): RunViewState {
  const run = state.gui.run.runs[RUN_ID];
  assert.ok(run !== undefined, '恢复卡应建立运行状态');
  return run;
}

function render(
  state: GuiAppState,
  onRebuild: () => void = () => undefined,
  expanded = false,
): string {
  const run = runOf(state);
  return renderToStaticMarkup(
    RunCard({
      view: deriveRunCard(run),
      budgetPolicy: run.budgetPolicy,
      stepLabel: undefined,
      expanded,
      onToggleEvidence: () => undefined,
      onStop: () => undefined,
      onPause: () => undefined,
      onResume: () => undefined,
      onRebuild,
      onInterrupt: () => undefined,
    }),
  );
}

function batch(events: readonly RunEvent[]): RunEventBatch {
  const entries = events.map((event, index) => ({ seq: index + 1, event }));
  const last = entries.at(-1);
  assert.ok(last !== undefined);
  return { runId: RUN_ID, seqFrom: 1, seqTo: last.seq, events: entries, emittedAt: AT };
}

test('session:open 的未终止运行建立「已中断」运行卡，可读 checkpoint 续接点', () => {
  const state = applySessionView(
    initialAppState(),
    viewOf({
      available: true,
      resumedFrom: 7,
      pendingSideEffects: [],
    }),
  );
  const run = runOf(state);
  assert.equal(runCardStatus(run), 'interrupted');
  assert.equal(run.startedAt, AT);
  assert.equal(run.recovery?.resumedFrom, 7);
  assert.equal(deriveRunCard(run).canRebuild, true);
  assert.equal(
    state.gui.session.items.filter(
      (item) => item.kind === 'card' && item.cardRef.cardType === 'run',
    ).length,
    1,
    '运行卡只插入一次',
  );

  const html = render(state);
  assert.match(html, /已中断/);
  assert.match(html, /从检查点重建/);
  assert.match(html, /可从最近检查点续接/);
  assert.doesNotMatch(html, /Trace #7/);
  assert.doesNotMatch(html, /开始于/);
  assert.doesNotMatch(html, /七步进度/);

  const details = render(state, () => undefined, true);
  assert.match(details, /Trace #7/);
  assert.match(details, /开始于/);
});

test('待确认副作用时重建按钮禁用并显示步骤原因', () => {
  const state = applySessionView(
    initialAppState(),
    viewOf({
      available: false,
      resumedFrom: 4,
      pendingSideEffects: [PENDING],
      blockedReason: 'pending_side_effect',
    }),
  );
  const card = deriveRunCard(runOf(state));
  assert.equal(card.canRebuild, false);
  assert.equal(card.recovery?.pendingSideEffects[0]?.stepId, 'S12');

  const html = render(state);
  assert.match(html, /待确认副作用/);
  assert.match(html, /S12/);
  assert.match(html, /确认前不能重建/);
  assert.match(html, /<button[^>]*disabled[^>]*>从检查点重建<\/button>/);
});

test('没有检查点时按钮同样禁用并说明原因', () => {
  const state = applySessionView(
    initialAppState(),
    viewOf({ available: false, pendingSideEffects: [], blockedReason: 'checkpoint_missing' }),
  );
  assert.equal(deriveRunCard(runOf(state)).canRebuild, false);
  const html = render(state);
  assert.match(html, /没有找到可用的检查点/);
  assert.match(html, /<button[^>]*disabled[^>]*>从检查点重建<\/button>/);
});

test('重建在途时按钮置忙，不重复派发', () => {
  const ready = applySessionView(
    initialAppState(),
    viewOf({ available: true, resumedFrom: 7, pendingSideEffects: [] }),
  );
  const busy = markRunRebuilding(ready, RUN_ID);
  const card = deriveRunCard(runOf(busy));
  assert.equal(card.canRebuild, false);
  assert.equal(card.recovery?.rebuilding, true);
  assert.match(render(busy), /正在重建/);
});

test('重建回执先收起恢复卡，随后新分段事件只应用一次并保留 resumedFrom', () => {
  const ready = applySessionView(
    initialAppState(),
    viewOf({ available: true, resumedFrom: 7, pendingSideEffects: [] }),
  );
  const settled = settleRunRebuilt(ready, RUN_ID, 7);
  const settledRun = runOf(settled);
  assert.equal(settledRun.recovery, undefined);
  assert.equal(settledRun.resumedFrom, 7);
  assert.equal(runCardStatus(settledRun), 'running');

  const source = demoRunEvents()[0];
  assert.ok(source !== undefined);
  const started = {
    ...source,
    runId: RUN_ID,
    timestamp: AT,
    resumedFrom: 7,
  } as RunEvent;
  const dispatched: RunEvent = {
    runId: RUN_ID,
    stepId: 'S08',
    state: 'Acting',
    timestamp: AT,
    type: 'action.dispatched',
    inputMode: 'anchored_touch',
    sideEffect: 'reversible',
    dispatchMs: 12,
  };
  const first = applyRunBatch(settled, batch([started, dispatched]));
  assert.deepEqual(first.applied, [1, 2]);
  const afterFirst = runOf(first.state);
  assert.equal(afterFirst.resumedFrom, 7);
  assert.equal(afterFirst.recovery, undefined);
  assert.equal(afterFirst.counters.dispatches, 1);
  assert.doesNotMatch(render(first.state), /续接 Trace #7/);
  assert.match(
    render(first.state, () => undefined, true),
    /续接 Trace #7/,
  );

  const replay = applyRunBatch(first.state, batch([started, dispatched]));
  assert.deepEqual(replay.applied, []);
  assert.equal(runOf(replay.state).counters.dispatches, 1, '同一批次不能重复派发');
});

test('服务层拒绝重建时保留卡片、原因与禁用状态', () => {
  const ready = applySessionView(
    initialAppState(),
    viewOf({ available: true, resumedFrom: 7, pendingSideEffects: [] }),
  );
  const blocked = blockRunRecovery(ready, RUN_ID, 'resume_rejected', 'RUN_RESUME_BLOCKED');
  const card = deriveRunCard(runOf(blocked));
  assert.equal(card.canRebuild, false);
  assert.equal(card.recovery?.blockedReason, 'resume_rejected');
  const html = render(blocked);
  assert.match(html, /RUN_RESUME_BLOCKED/);
  assert.match(html, /<button[^>]*disabled[^>]*>从检查点重建<\/button>/);
});
