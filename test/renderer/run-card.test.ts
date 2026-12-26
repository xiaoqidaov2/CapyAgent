import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RunEventBatch } from '../../src/contracts/ipc.js';
import type { RunEvent } from '../../src/contracts/run.js';
import { demoRunEvents, demoSessionsView } from '../../src/main/services/demo-fixtures.js';
import { ConfirmCard } from '../../src/renderer/components/ConfirmCard.js';
import { RunCard } from '../../src/renderer/components/RunCard.js';
import {
  applyRunBatch,
  applyRunEvidence,
  applySessionView,
  authorizationCardOf,
  type GuiAppState,
  initialAppState,
} from '../../src/renderer/state/gui-reducer.js';
import {
  deriveRunCard,
  initialRunView,
  latestRunIdOf,
  type RunViewState,
  runCardStatus,
} from '../../src/renderer/state/stores.js';

/**
 * 运行卡与危险动作卡的事件绑定（Issue #14 验收：三张卡片按事件原位更新）。
 *
 * 断言分两层：状态层折叠结果（哪个事件改了哪个字段）与静态渲染输出（用户看到什么）。
 * 不重复 `apply-run-event.ts` 已有测试覆盖的幂等/缺口语义。
 */

const START = '2026-12-09T10:00:00.000Z';

function batch(runId: string, events: readonly RunEvent[], fromSeq: number): RunEventBatch {
  const entries = events.map((event, index) => ({ seq: fromSeq + index, event }));
  const first = entries[0];
  const last = entries[entries.length - 1];
  assert.ok(first !== undefined && last !== undefined);
  return {
    runId,
    seqFrom: first.seq,
    seqTo: last.seq,
    events: entries,
    emittedAt: START,
  };
}

function feed(state: GuiAppState, runId: string, events: readonly RunEvent[]): GuiAppState {
  const next = applyRunBatch(state, batch(runId, events, 1));
  return next.state;
}

function runOf(state: GuiAppState, runId: string): RunViewState {
  const run = state.gui.run.runs[runId];
  assert.ok(run !== undefined, `运行 ${runId} 应存在`);
  return run;
}

function renderRun(state: GuiAppState, runId: string, expanded = false): string {
  const run = runOf(state, runId);
  return renderToStaticMarkup(
    RunCard({
      view: deriveRunCard(run),
      stepLabel: state.actionLabels[run.currentStep?.stepId ?? '']?.label,
      expanded,
      onToggleEvidence: () => undefined,
      onStop: () => undefined,
      onPause: () => undefined,
      onResume: () => undefined,
      onRebuild: () => undefined,
      onInterrupt: () => undefined,
    }),
  );
}

const scripted = demoRunEvents();

test('补齐遗漏的历史卡不能遮住当前运行的待授权和用量，重开也不丢卡', () => {
  const view = demoSessionsView();
  const opened = applySessionView(initialAppState(), view);
  const pending = feed(opened, 'run-01', scripted);
  for (const state of [pending, applySessionView(pending, view)]) {
    const id = latestRunIdOf(state.gui.session.items);
    assert.equal(id, 'run-01');
    assert.deepEqual(runOf(state, id).pendingAuthIds, ['auth_7f3a']);
    assert.ok(runOf(state, id).budget);
    assert.equal(
      state.gui.session.items.filter((item) => item.kind === 'card' && item.cardRef.id === 'run-02')
        .length,
      1,
    );
  }
});

test('run.started 建立运行卡：状态「运行中」，收到用量事件前不虚构统计', () => {
  const started = scripted[0];
  assert.ok(started !== undefined);
  const state = feed(initialAppState(), 'run-01', [started]);
  const run = runOf(state, 'run-01');

  assert.equal(run.phase, 'Probing');
  assert.equal(runCardStatus(run), 'running');
  assert.equal(run.budget, undefined);

  const html = renderRun(state, 'run-01');
  assert.match(html, /运行状态/);
  assert.match(html, /运行中/);
  assert.match(html, /模型探索/);
  assert.doesNotMatch(html, /费用/);
  assert.doesNotMatch(html, /Token/);
  assert.doesNotMatch(html, /工具调用结果/);
});

test('运行中显示暂停按钮，Paused 时只显示恢复', () => {
  const start = scripted[0];
  assert.ok(start !== undefined);
  const runningHtml = renderRun(feed(initialAppState(), 'run-01', [start]), 'run-01');
  assert.match(runningHtml, /<button[^>]*>暂停<\/button>/);

  const paused: RunEvent = {
    runId: 'run-01',
    stepId: '',
    state: 'Paused',
    timestamp: START,
    type: 'run.state',
    from: 'Observing',
    to: 'Paused',
    reason: 'pause',
  };
  const state = feed(initialAppState(), 'run-01', [start, paused]);
  assert.equal(runCardStatus(runOf(state, 'run-01')), 'paused');
  const pausedHtml = renderRun(state, 'run-01');
  assert.match(pausedHtml, /已暂停/);
  assert.match(pausedHtml, /<button[^>]*>恢复<\/button>/);
  assert.doesNotMatch(pausedHtml, /<button[^>]*>暂停<\/button>/);
});

test('七步进度随 run.state 推进，卡片不新增第二张', () => {
  const state = feed(initialAppState(), 'run-01', scripted.slice(0, 7));
  const run = runOf(state, 'run-01');
  assert.equal(run.phase, 'Guarding');
  assert.equal(run.barIndex, 3);

  const html = renderRun(state, 'run-01');
  assert.equal((html.match(/data-card="run"/g) ?? []).length, 1);
  assert.match(html, /data-state="current"/);
  // 已完成阶段与当前阶段各一份，未来阶段不带 done/current。
  assert.equal((html.match(/data-state="done"/g) ?? []).length, 3);
});

test('decision.ready 写入当前步骤与动作类型，attempt 从 0 起', () => {
  const state = feed(initialAppState(), 'run-01', scripted.slice(0, 6));
  const run = runOf(state, 'run-01');
  assert.equal(run.currentStep?.stepId, 'S07');
  assert.equal(run.currentStep?.actionKind, 'tap');
  assert.equal(run.currentStep?.sideEffect, 'readOnly');
  assert.equal(run.currentStep?.attempt, 0);
  assert.equal(run.counters.decisions, 1);

  const html = renderRun(state, 'run-01');
  assert.match(html, /当前步骤/);
  assert.match(html, /S07/);
  assert.match(html, /只读/);
  assert.match(html, /第 0 次尝试/);
  // 动作摘要来自 decision.ready，界面显示中文动作而不是原始 kind。
  assert.match(html, /点击「每日任务」/);
});

test('budget.updated 原位更新用量：首屏保留步数与时长，Token 与费用进入详情', () => {
  const state = feed(initialAppState(), 'run-01', scripted.slice(0, 10));
  const run = runOf(state, 'run-01');
  assert.equal(run.budget?.stepsUsed, 18);
  assert.equal(run.budget?.tokensUsed, 24_600);
  assert.equal(run.budget?.costUsed, 0.32);

  const firstScreen = renderRun(state, 'run-01');
  assert.equal((firstScreen.match(/data-card="run"/g) ?? []).length, 1);
  assert.match(firstScreen, />18<.*>2:14</);
  assert.doesNotMatch(firstScreen, />24600<|\$0\.32|18 \/ 40|2:14 \/ 15:00/);

  const details = renderRun(state, 'run-01', true);
  assert.match(details, />24600</);
  assert.match(details, /\$0\.32/);
  assert.doesNotMatch(details, /24600 \/ |\$0\.32 \/ /);
  assert.match(details, /工具调用结果/);
});

test('authorization.required 生成唯一危险动作卡，驱动「等待授权」状态', () => {
  const state = feed(initialAppState(), 'run-01', scripted);
  const run = runOf(state, 'run-01');

  assert.deepEqual(run.pendingAuthIds, ['auth_7f3a']);
  assert.equal(runCardStatus(run), 'awaiting_authorization');
  const card = run.authorizationCards.auth_7f3a;
  assert.ok(card !== undefined);
  assert.equal(card.status, 'pending');
  assert.equal(card.stepId, 'S12');
  assert.equal(card.sideEffect, 'dangerous');
  assert.equal(card.workflowVersion, '1.5.0');

  const authItems = state.gui.session.items.filter(
    (item) => item.kind === 'card' && item.cardRef.cardType === 'authorization',
  );
  assert.equal(authItems.length, 1, '同一 authId 只插入一张卡');

  const html = renderToStaticMarkup(
    ConfirmCard({
      view: card,
      actionLabel: '点击「购买」',
      anchorLabel: '锚点：OCR「购买」· 区域 10%,20% 30%×10%',
      riskRule: '真实支付',
      blockingRun: true,
      onApprove: () => undefined,
      onDeny: () => undefined,
      evidence: undefined,
      evidenceLoading: false,
      evidenceError: undefined,
      evidenceExpanded: false,
      onToggleEvidence: () => undefined,
    }),
  );
  assert.match(html, /危险动作待确认/);
  assert.match(html, /阻塞运行/);
  assert.match(html, /点击「购买」/);
  assert.match(html, /危险/);
  assert.match(html, /仅本次执行/);
  assert.match(html, /允许本次执行/);
  assert.match(html, /绑定 1\.5\.0 · 版本变化即失效/);
  assert.match(html, /aria-live="assertive"/);
});

test('运行卡在等待授权时首屏显示阻塞说明与停止动作，可定位授权卡', () => {
  const state = feed(initialAppState(), 'run-01', scripted);
  const html = renderRun(state, 'run-01');
  assert.match(html, /等待授权/);
  assert.match(html, /等待你确认危险动作/);
  assert.match(html, /<button[^>]*data-variant="stop"/);
  assert.equal(authorizationCardOf(state, 'auth_7f3a')?.status, 'pending');
});

test('待确认副作用时首屏显示阻塞说明与停止动作', () => {
  const run: RunViewState = {
    ...initialRunView('run-side'),
    phase: 'PendingSideEffectConfirmation',
    pendingSideEffects: [
      {
        stepId: 'S12',
        actionDigest: 'digest-s12',
        sideEffect: 'dangerous',
        status: 'possibly_executed',
        confirmation: 'pending',
        recordedAt: START,
      },
    ],
  };
  const html = renderToStaticMarkup(
    RunCard({
      view: deriveRunCard(run),
      stepLabel: undefined,
      expanded: false,
      onToggleEvidence: () => undefined,
      onStop: () => undefined,
      onPause: () => undefined,
      onResume: () => undefined,
      onRebuild: () => undefined,
      onInterrupt: () => undefined,
    }),
  );
  assert.match(html, /待确认副作用/);
  assert.match(html, /S12 的输入可能已执行/);
  assert.match(html, /确认前不会重试/);
  assert.match(html, /<button[^>]*data-variant="stop"/);
});

test('run.ended 冻结运行卡并显示终止态与原因，完整错误码进入详情', () => {
  const ended: RunEvent = {
    type: 'run.ended',
    runId: 'run-01',
    stepId: '',
    state: 'Failed',
    timestamp: START,
    terminal: 'Failed',
    errorCode: 'WORKFLOW_ASSERTION_FAILED',
    reason: '后置断言未通过',
  };
  const state = feed(initialAppState(), 'run-01', [...scripted, ended]);
  const run = runOf(state, 'run-01');
  assert.equal(run.terminal?.state, 'Failed');
  assert.equal(runCardStatus(run), 'failed');

  const html = renderRun(state, 'run-01');
  assert.match(html, /失败/);
  assert.match(html, /后置断言未通过/);
  assert.match(html, /生成修复 Candidate/);
  assert.match(html, /再次复跑/);
  assert.doesNotMatch(html, /WORKFLOW_ASSERTION_FAILED/);
  // 停止入口在终止后消失（TRD §7.5.1）。
  assert.doesNotMatch(html, />停止</);

  const details = renderRun(state, 'run-01', true);
  assert.match(details, /WORKFLOW_ASSERTION_FAILED/);
});

test('运行结束后授权卡失效为只读，不随新事件复活', () => {
  const ended: RunEvent = {
    type: 'run.ended',
    runId: 'run-01',
    stepId: '',
    state: 'Aborted',
    timestamp: START,
    terminal: 'Aborted',
  };
  const state = feed(initialAppState(), 'run-01', [...scripted, ended]);
  const card = authorizationCardOf(state, 'auth_7f3a');
  assert.equal(card?.status, 'invalid');
  assert.equal(card?.invalidReason, 'run_ended');

  const html = renderToStaticMarkup(
    ConfirmCard({
      view: card ?? {
        authId: 'auth_7f3a',
        runId: 'run-01',
        stepId: 'S12',
        actionDigest: 'x',
        sideEffect: 'dangerous',
        workflowVersion: '1.5.0',
        status: 'invalid',
        issuedAt: START,
        recordedAt: undefined,
        invalidReason: 'run_ended',
      },
      actionLabel: '点击「购买」',
      anchorLabel: '锚点：OCR「购买」',
      riskRule: '真实支付',
      blockingRun: false,
      onApprove: () => undefined,
      onDeny: () => undefined,
      evidence: [],
      evidenceLoading: false,
      evidenceError: undefined,
      evidenceExpanded: false,
      onToggleEvidence: () => undefined,
    }),
  );
  assert.match(html, /授权已失效/);
  assert.match(html, /运行已结束/);
  assert.match(html, /disabled/);
});

test('同一事件重放不改变卡片内容（原位更新，不重复插入）', () => {
  const once = feed(initialAppState(), 'run-01', scripted);
  const twice = applyRunBatch(once, batch('run-01', [scripted[3] as RunEvent], 4)).state;
  assert.equal(twice.gui.run.runs['run-01']?.lastSeq, once.gui.run.runs['run-01']?.lastSeq);
  assert.equal(twice.gui.session.items.length, once.gui.session.items.length);
});

test('seq 缺口时卡片保持最后已知状态并请求快照', () => {
  const state = feed(initialAppState(), 'run-01', scripted.slice(0, 2));
  const gap = applyRunBatch(state, batch('run-01', [scripted[5] as RunEvent], 9));
  assert.equal(gap.state.gui.run.runs['run-01']?.lastSeq, 2);
  assert.match(gap.state.streamNotice ?? '', /连接中断/);
  assert.deepEqual(gap.buffered, [9]);
});

test('运行卡键盘可达：停止与更多是原生按钮，详情展开可 Tab 到达', () => {
  const state = feed(initialAppState(), 'run-01', scripted);
  const html = renderRun(state, 'run-01', true);
  assert.match(html, /<button type="button"[^>]*data-variant="stop"/);
  assert.match(html, /aria-label="更多"/);
  assert.match(html, /展开详情|收起详情/);
});

test('work 运行卡：标工作区路径与任务徽标，展开证据不出现截图', () => {
  const started: RunEvent = {
    runId: 'run-work',
    stepId: '',
    state: 'Probing',
    timestamp: START,
    type: 'run.started',
    mode: 'work',
    workspace: {
      root: 'C:/projects/capyagent',
      cwd: 'C:/projects/capyagent',
      allowedRoots: ['C:/projects/capyagent'],
    },
  };
  const state = feed(initialAppState(), 'run-work', [started]);
  const run = runOf(state, 'run-work');
  assert.equal(run.workspaceRoot, 'C:/projects/capyagent');

  const html = renderRun(state, 'run-work', true);
  assert.match(html, /工作区任务/);
  assert.match(html, /C:\/projects\/capyagent/);
  assert.match(html, /本轮暂无画面/);
  assert.doesNotMatch(html, /当前帧截图/);
});

test('重启后已完成运行卡：证据展开显示该步工具结果摘要，不泄露 artifact', () => {
  const state = applySessionView(initialAppState(), {
    session: {
      sessionId: 'ses-work',
      title: '读取 package.json',
      mode: 'work',
      lastRun: { runId: 'run-work', terminal: 'Done', at: START },
      updatedAt: START,
    },
    items: [
      {
        kind: 'card',
        itemId: 'card-run-work',
        cardRef: { cardType: 'run', id: 'run-work' },
      },
    ],
    runs: [
      {
        runId: 'run-work',
        mode: 'work',
        startedAt: START,
        terminal: 'Done',
        budget: { stepsUsed: 2, durationMs: 1000, tokensUsed: 42, costUsed: null },
      },
    ],
    candidates: [],
  });
  assert.equal(runCardStatus(runOf(state, 'run-work')), 'done');

  const withEvidence = applyRunEvidence(state, 'run-work', [
    {
      seq: 1,
      stepId: 'step-001',
      actionKind: 'readFile',
      status: 'success',
      sideEffect: 'readOnly',
      durationMs: 12,
      startedAt: START,
      summary: 'read package.json lines 1-7 of 7 (113B, file 113B)',
      truncated: true,
    },
  ]);
  const html = renderRun(withEvidence, 'run-work', true);
  assert.match(html, /工具调用结果/);
  assert.match(html, /step-001 · readFile/);
  assert.match(html, /read package.json lines 1-7 of 7/);
  assert.match(html, /摘要已截断/);
  assert.match(html, /完整结果在 artifact/);
  assert.match(html, /步数<\/span><span>2<\/span>/, '重启后从冻结记录恢复步数');
  assert.match(html, /Token<\/span><span>42<\/span>/, '重启后从冻结记录恢复 Token 用量');
  assert.doesNotMatch(html, /停止/);
});
