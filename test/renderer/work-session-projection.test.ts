import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RunEventBatch, SessionView } from '../../src/contracts/ipc.js';
import type { RunProgress } from '../../src/contracts/run.js';
import type { TraceStep } from '../../src/contracts/trace.js';
import type { LoopResult } from '../../src/core/loop/loop.js';
import { FileTraceSink } from '../../src/core/trace/trace-sink.js';
import { validateInvokeResponse } from '../../src/main/ipc/validate.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import {
  type GuiRunExecutor,
  type GuiRunExecutorArgs,
  RealGuiService,
} from '../../src/main/services/real-service.js';
import { reduceAppState } from '../../src/renderer/state/app-reducer.js';
import { applySessionView, initialAppState } from '../../src/renderer/state/gui-reducer.js';
import { deriveRunCard } from '../../src/renderer/state/stores.js';

/**
 * Issue #82：work 会话的投影。
 *
 * 服务层提交后 `session:open` 的响应必须能过 IPC 契约，并让渲染层立即可见会话；
 * 重启后已完成 run 从 `StoredSession.runs` 重建只读卡，未完成仍走恢复卡。
 */

const NOW = 1_700_000_000_000;

function sinkOf(batches: RunEventBatch[]): EventSink {
  return {
    runEvent(batch) {
      batches.push(batch);
    },
    capabilityEvent() {},
  };
}

function doneResult(runId: string): LoopResult {
  return {
    runId,
    terminal: 'Done',
    modelCalls: 1,
    steps: 2,
    budget: { stepsUsed: 2, durationMs: 1000, tokensUsed: 42, costUsed: null },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    pendingSideEffects: [],
  };
}

function workProgress(args: GuiRunExecutorArgs, state: RunProgress['state']): RunProgress {
  assert.ok(args.workspace !== undefined);
  return {
    schemaVersion: 2,
    runId: args.runId,
    sessionId: args.sessionId,
    mode: 'work',
    startedAt: new Date(NOW).toISOString(),
    state,
    stepId: 'step-001',
    modelCalls: 1,
    steps: { total: 1, succeeded: 1, failed: 0, interrupted: 0, skipped: 0 },
    budget: { stepsUsed: 1, durationMs: 20, tokensUsed: 7, costUsed: null },
    workspace: args.workspace,
    pendingSideEffects: [],
  };
}

function openValidated(view: unknown): SessionView {
  const checked = validateInvokeResponse('capyagent:session:open', {
    requestId: 'req-1',
    ok: true,
    data: view,
  });
  assert.equal(checked.ok, true, checked.ok ? '' : checked.message);
  assert.ok(checked.ok);
  return checked.data;
}

test('work 提交后 session:open 可投影；重启后已完成 run 卡只读可见', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-work-projection-'));
  const workspace = await mkdtemp(path.join(tmpdir(), 'capyagent-work-projection-ws-'));
  const release = Promise.withResolvers<void>();
  try {
    const executor: GuiRunExecutor = async (args) => {
      args.control.publish(workProgress(args, 'Observing'));
      await release.promise;
      const tracePath = path.join(dataRoot, 'traces', args.runId, 'trace.jsonl');
      const sink = await FileTraceSink.open(tracePath);
      const step: TraceStep = {
        seq: 1,
        startedAt: new Date(NOW).toISOString(),
        durationMs: 12,
        action: {
          kind: 'readFile',
          sideEffect: 'readOnly',
          reason: '读取 package.json',
        },
        assertionResults: [],
        toolResult: {
          stepId: 'step-001',
          actionKind: 'readFile',
          ok: true,
          summary: 'read package.json lines 1-7 of 7 (113B, file 113B)',
          truncated: false,
        },
        status: 'success',
      };
      await sink.appendStep(step);
      return { result: doneResult(args.runId), tracePath };
    };
    const service = new RealGuiService({
      sink: sinkOf([]),
      dataRoot,
      clock: { now: () => NOW },
      executor,
    });

    const first = await service.submitGoal({
      text: '读取 package.json',
      mode: 'work',
      workspaceRoot: workspace,
    });
    assert.equal(first.accepted, true);

    // 走查路径：首轮提交后立刻 session:open；活跃运行快照必须过契约校验。
    const active = openValidated(await service.openSession({ sessionId: first.sessionId }));
    const state = applySessionView(initialAppState(), active);
    assert.equal(state.gui.session.sessions.length, 1, '首轮后左栏应有该会话');
    assert.equal(state.gui.session.currentSessionId, first.sessionId);
    assert.equal(state.gui.session.sessions[0]?.mode, 'work');
    assert.equal(state.gui.session.sessions[0]?.title, '读取 package.json');
    assert.equal(state.gui.run.runs[first.runId ?? '']?.mode, 'work');

    // 第二次提交显式带 sessionId 时不得新建会话（渲染层用当前 work 会话）。
    release.resolve();
    await service.waitForIdle();
    const second = await service.submitGoal({
      text: '第二轮',
      mode: 'work',
      workspaceRoot: workspace,
      sessionId: first.sessionId,
    });
    assert.equal(second.sessionId, first.sessionId);
    await service.waitForIdle();

    const reopened = openValidated(await service.openSession({ sessionId: first.sessionId }));
    const restarted = applySessionView(initialAppState(), reopened);
    assert.equal(restarted.gui.session.sessions.length, 1);
    const terminalRun = restarted.gui.run.runs[second.runId ?? ''];
    assert.ok(terminalRun !== undefined, '重启后已完成运行应重建运行卡');
    assert.equal(terminalRun.terminal?.state, 'Done');
    assert.equal(terminalRun.budget?.stepsUsed, 2, '重启后运行卡保留冻结预算');
    assert.equal(deriveRunCard(terminalRun).canStop, false, '已完成卡只读');
    assert.equal(
      restarted.gui.session.items.some(
        (item) =>
          item.kind === 'card' &&
          item.cardRef.cardType === 'run' &&
          item.cardRef.id === second.runId,
      ),
      true,
      '已完成运行的卡仍在对话流里',
    );

    // 证据按需读取：只返回摘要与审计字段，完整内容不进 IPC。
    const evidence = validateInvokeResponse('capyagent:run:evidence', {
      requestId: 'req-2',
      ok: true,
      data: await service.runEvidence({ runId: second.runId ?? '' }),
    });
    assert.equal(evidence.ok, true, evidence.ok ? '' : evidence.message);
    if (!evidence.ok) return;
    assert.equal(evidence.data.steps[0]?.stepId, 'step-001');
    assert.equal(evidence.data.steps[0]?.actionKind, 'readFile');
    assert.equal(
      evidence.data.steps[0]?.summary,
      'read package.json lines 1-7 of 7 (113B, file 113B)',
    );
    assert.equal('artifact' in (evidence.data.steps[0] as object), false);

    await service.dispose();
  } finally {
    release.resolve();
    await rm(dataRoot, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test('慢启动的旧会话列表与旧摘要不会清掉刚提交的 work 会话', () => {
  const view: SessionView = {
    session: {
      sessionId: 'ses-work',
      title: '读取 package.json',
      mode: 'work',
      lastRun: { runId: 'run-1', at: '2026-12-11T10:00:00.000Z' },
      updatedAt: '2026-12-11T10:00:00.000Z',
    },
    items: [],
    runs: [{ runId: 'run-1', mode: 'work', startedAt: '2026-12-11T10:00:00.000Z' }],
    candidates: [],
  };
  const state = applySessionView(initialAppState(), view);

  // 初始加载在提交之后才返回空列表：不能把会话从左栏抹掉。
  const staleEmpty = reduceAppState(state, { kind: 'sessions', sessions: [] });
  assert.equal(staleEmpty.gui.session.sessions.length, 1);
  assert.equal(staleEmpty.gui.session.currentSessionId, 'ses-work');

  // 同 ID 但更旧的摘要（例如运行前的列表快照）不覆盖当前事实。
  const older = {
    ...view.session,
    lastRun: undefined,
    updatedAt: '2026-12-11T09:00:00.000Z',
  };
  const staleSummary = reduceAppState(state, { kind: 'sessions', sessions: [older] });
  assert.equal(staleSummary.gui.session.sessions[0]?.lastRun?.runId, 'run-1');
});
