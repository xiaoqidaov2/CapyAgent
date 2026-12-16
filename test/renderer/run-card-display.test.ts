import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactNode, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationItem, RunEvidenceStep, SessionSummary } from '../../src/contracts/ipc.js';
import { ConfirmCard } from '../../src/renderer/components/ConfirmCard.js';
import { roundOfSession, sessionHeading } from '../../src/renderer/components/Conversation.js';
import { RunCard } from '../../src/renderer/components/RunCard.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import {
  type BudgetView,
  budgetViewOf,
  composerBudgetLine,
} from '../../src/renderer/state/budget-view.js';
import {
  type AuthorizationCardView,
  deriveRunCard,
  initialRunView,
  latestRunIdOf,
  type RunViewState,
} from '../../src/renderer/state/stores.js';
import { byText, clickElement, renderUi } from './dom.js';

/**
 * Issue #87：三处显示缺陷的回归。
 *
 * 1) 授权卡「查看动作证据」必须有真实行为（复用 run:evidence 的步骤摘要）；
 * 2) 标题栏轮次来自会话数据，不写死；
 * 3) 输入区与运行卡读同一个 BudgetPolicy/Snapshot。
 */

const START = '2026-12-11T10:00:00.000Z';

function authCard(overrides: Partial<AuthorizationCardView> = {}): AuthorizationCardView {
  return {
    authId: 'auth_7f3a',
    runId: 'run-87',
    stepId: 'S12',
    actionDigest: 'digest-1',
    sideEffect: 'dangerous',
    workflowVersion: '1.5.0',
    status: 'pending',
    issuedAt: START,
    recordedAt: undefined,
    invalidReason: undefined,
    ...overrides,
  };
}

const EVIDENCE: RunEvidenceStep[] = [
  {
    seq: 11,
    stepId: 'S11',
    actionKind: 'tap',
    status: 'success',
    sideEffect: 'readOnly',
    durationMs: 1200,
    startedAt: START,
    summary: '已打开商店并定位「购买」',
  },
];

function EvidenceHost(props: { evidence: readonly RunEvidenceStep[] }): ReactNode {
  const [expanded, setExpanded] = useState(false);
  return createElement(ConfirmCard, {
    view: authCard(),
    actionLabel: '点击「购买」',
    anchorLabel: '锚点：OCR「购买」· 区域 10%,20% 30%×10%',
    riskRule: '真实支付',
    blockingRun: true,
    onApprove: () => undefined,
    onDeny: () => undefined,
    evidence: props.evidence,
    evidenceLoading: false,
    evidenceError: undefined,
    evidenceExpanded: expanded,
    onToggleEvidence: () => setExpanded((previous) => !previous),
  });
}

test('授权卡「查看动作证据」可展开/收起此前工具证据', async () => {
  const mounted = await renderUi(createElement(EvidenceHost, { evidence: EVIDENCE }));
  try {
    assert.equal(mounted.container.querySelector('#auth-evidence-auth_7f3a'), null);
    await clickElement(byText(T.confirmCard.evidence));

    const panel = mounted.container.querySelector('#auth-evidence-auth_7f3a');
    assert.ok(panel !== null, '点击后应出现证据面板');
    assert.match(panel.textContent ?? '', /S11 · tap/);
    assert.match(panel.textContent ?? '', /已打开商店并定位「购买」/);
    assert.equal(
      mounted.container
        .querySelector('[aria-controls="auth-evidence-auth_7f3a"]')
        ?.getAttribute('aria-expanded'),
      'true',
    );

    await clickElement(byText(T.confirmCard.evidenceHide));
    assert.equal(mounted.container.querySelector('#auth-evidence-auth_7f3a'), null);
  } finally {
    await mounted.unmount();
  }
});

test('授权卡证据为只读列表：加载失败与原因为用户可见', () => {
  const html = renderToStaticMarkup(
    ConfirmCard({
      view: authCard(),
      actionLabel: '点击「购买」',
      anchorLabel: '锚点：OCR「购买」',
      riskRule: '真实支付',
      blockingRun: true,
      onApprove: () => undefined,
      onDeny: () => undefined,
      evidence: undefined,
      evidenceLoading: false,
      evidenceError: 'Trace 读取失败',
      evidenceExpanded: true,
      onToggleEvidence: () => undefined,
    }),
  );
  assert.match(html, /动作证据读取失败：Trace 读取失败/);
  assert.match(html, /aria-expanded="true"/);
});

test('轮次来自会话目标条目，不再硬编码', () => {
  const items: ConversationItem[] = [
    { kind: 'user_goal', itemId: 'msg-1', text: '第一轮', mode: 'work', at: START },
    { kind: 'card', itemId: 'card-run-1', cardRef: { cardType: 'run', id: 'run-1' } },
    { kind: 'user_goal', itemId: 'msg-2', text: '第二轮', mode: 'work', at: START },
    { kind: 'card', itemId: 'card-run-2', cardRef: { cardType: 'run', id: 'run-2' } },
  ];
  const session: SessionSummary = {
    sessionId: 'session-87',
    title: '修好失败的测试',
    mode: 'work',
    updatedAt: START,
  };

  assert.equal(roundOfSession(items), 2);
  assert.equal(latestRunIdOf(items), 'run-2');
  assert.equal(sessionHeading(session, roundOfSession(items)), '修好失败的测试 · 第 2 轮');
  assert.equal(roundOfSession([]), 1, '空会话按第 1 轮显示');
});

test('输入区与运行卡读同一预算视图，数字一致', () => {
  const policy = { maxSteps: 16, maxDurationMs: 600_000, maxTokens: 200_000 };
  const run: RunViewState = {
    ...initialRunView('run-87'),
    mode: 'work',
    budgetPolicy: policy,
    budget: { stepsUsed: 3, durationMs: 65_000, tokensUsed: 1200, costUsed: 0.32 },
  };
  const fallback: BudgetView = {
    policy: { maxSteps: 12, maxDurationMs: 600_000, maxTokens: 200_000 },
    snapshot: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
  };

  const view = budgetViewOf(run, fallback);
  assert.deepEqual(view, { policy, snapshot: run.budget });
  assert.equal(composerBudgetLine(view), '预算 3/16 步 · ¥0.32');

  const first = renderToStaticMarkup(
    RunCard({
      view: deriveRunCard(run),
      budgetPolicy: view?.policy,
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
  assert.match(first, /3 \/ 16/);
  assert.doesNotMatch(first, /¥0\.32/);

  const details = renderToStaticMarkup(
    RunCard({
      view: deriveRunCard(run),
      budgetPolicy: view?.policy,
      stepLabel: undefined,
      expanded: true,
      onToggleEvidence: () => undefined,
      onStop: () => undefined,
      onPause: () => undefined,
      onResume: () => undefined,
      onRebuild: () => undefined,
      onInterrupt: () => undefined,
    }),
  );
  assert.match(details, /¥0\.32/);
});

test('没有运行策略时输入区退回本次模式读取的预算', () => {
  const fallback: BudgetView = {
    policy: { maxSteps: 200, maxDurationMs: 1_800_000, maxTokens: 1_000 },
    snapshot: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
  };
  assert.deepEqual(budgetViewOf(undefined, fallback), fallback);
  assert.equal(composerBudgetLine(fallback), '预算 0/200 步 · —');
});
