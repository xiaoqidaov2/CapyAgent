import './dom-setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActivitySummary, ScheduleSummary } from '../../src/contracts/ipc.js';
import { RightRail, type RightRailProps } from '../../src/renderer/components/RightRail.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { deriveRunCard, initialRunView, type RightRailSectionId } from '../../src/renderer/state/stores.js';
import { clickElement, renderUi } from './dom.js';

/**
 * 右栏：工作模式不显示窗口绑定阻塞；默认只展开连接与当前运行；折叠栏可操作；
 * 阻塞时当前运行强制展开，并可定位到对应卡片。
 */

const SECTIONS = {
  connection: false,
  currentRun: false,
  schedules: true,
  activity: true,
} as const;

const SCHEDULE: ScheduleSummary = {
  scheduleId: 'schedule-1',
  name: '每日探索',
  enabled: true,
  nextRunAt: '2026-12-17T01:00:00.000Z',
};

const ACTIVITY: ActivitySummary = {
  runs: 4,
  succeeded: 3,
  failed: 1,
  stopped: 0,
  modelCalls: 12,
  tokens: 3456,
  costUsd: 0.42,
};

function props(overrides: Partial<RightRailProps> = {}): RightRailProps {
  return {
    collapsed: false,
    sectionsCollapsed: SECTIONS,
    mode: 'work',
    workspacePath: 'C:/projects/lingyi',
    capability: undefined,
    run: undefined,
    budget: undefined,
    schedules: [],
    activity: undefined,
    probing: false,
    pendingAuthCount: 0,
    pendingSideEffectCount: 0,
    onExpand: () => undefined,
    onCollapse: () => undefined,
    onToggleSection: () => undefined,
    onChooseWindow: () => undefined,
    onReprobe: () => undefined,
    onMarkAnomaly: () => undefined,
    onJumpToCard: () => undefined,
    onManageSchedules: () => undefined,
    runtimeConfigMissing: false,
    onOpenRuntimeConfig: () => undefined,
    ...overrides,
  };
}

test('work 模式显示工作区，不显示选择窗口或窗口能力探测', () => {
  const html = renderToStaticMarkup(RightRail(props()));
  assert.match(html, /工作区任务/);
  assert.match(html, /C:\/projects\/lingyi/);
  assert.match(html, /工作模式不绑定游戏窗口/);
  assert.doesNotMatch(html, /选择窗口/);
  assert.doesNotMatch(html, /未绑定窗口/);
  assert.doesNotMatch(html, /探测状态|重新探测|标记输入异常/);
});

test('窗口模式仍显示选择窗口入口', () => {
  const html = renderToStaticMarkup(
    RightRail(props({ mode: 'explore', workspacePath: undefined })),
  );
  assert.match(html, /选择窗口/);
  assert.doesNotMatch(html, /工作区任务/);
});

test('默认展开连接与当前运行，折叠定时任务与活动并保留一行摘要', async () => {
  const mounted = await renderUi(
    createElement(
      RightRail,
      props({ schedules: [SCHEDULE], activity: ACTIVITY }),
    ),
  );
  try {
    const section = (id: RightRailSectionId): HTMLElement => {
      const found = document.querySelector<HTMLElement>(`section[data-section="${id}"]`);
      assert.notEqual(found, null, `缺少 ${id} 分区`);
      return found as HTMLElement;
    };
    assert.equal(section('connection').dataset.collapsed, 'false');
    assert.equal(section('currentRun').dataset.collapsed, 'false');
    assert.equal(section('schedules').dataset.collapsed, 'true');
    assert.equal(section('activity').dataset.collapsed, 'true');
    assert.notEqual(section('schedules').querySelector('[data-section-summary]'), null);
    assert.notEqual(section('activity').querySelector('[data-section-summary]'), null);
    assert.equal(document.getElementById('rail-section-schedules'), null);
    assert.equal(document.getElementById('rail-section-activity'), null);
  } finally {
    await mounted.unmount();
  }
});

test('折叠右栏的展开按钮绑定回调，展开右栏提供折叠入口', async () => {
  let expanded = 0;
  const collapsed = await renderUi(
    createElement(RightRail, props({ collapsed: true, onExpand: () => (expanded += 1) })),
  );
  try {
    const expandButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="展开右栏"]',
    );
    assert.notEqual(expandButton, null);
    await clickElement(expandButton as HTMLButtonElement);
    assert.equal(expanded, 1);
  } finally {
    await collapsed.unmount();
  }

  let collapsedCalls = 0;
  const mounted = await renderUi(
    createElement(RightRail, props({ onCollapse: () => (collapsedCalls += 1) })),
  );
  try {
    const collapseButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="折叠右栏"]',
    );
    assert.notEqual(collapseButton, null);
    await clickElement(collapseButton as HTMLButtonElement);
    assert.equal(collapsedCalls, 1);
  } finally {
    await mounted.unmount();
  }
});

test('分区标题点击回调对应的 section id，并更新 aria-expanded', async () => {
  const toggled: RightRailSectionId[] = [];
  const mounted = await renderUi(
    createElement(RightRail, props({ onToggleSection: (id) => toggled.push(id) })),
  );
  try {
    const toggle = document.querySelector<HTMLButtonElement>(
      'button[aria-controls="rail-section-schedules"]',
    );
    assert.notEqual(toggle, null);
    assert.equal(toggle?.getAttribute('aria-expanded'), 'false');
    await clickElement(toggle as HTMLButtonElement);
    assert.deepEqual(toggled, ['schedules']);
  } finally {
    await mounted.unmount();
  }
});

test('有阻塞时当前运行强制展开，定位按钮绑定回调', async () => {
  const run = deriveRunCard({
    ...initialRunView('run-1'),
    phase: 'AwaitingAuthorization',
    barIndex: 3,
  });
  let jumped = 0;
  const mounted = await renderUi(
    createElement(
      RightRail,
      props({
        sectionsCollapsed: { ...SECTIONS, currentRun: true },
        run,
        pendingAuthCount: 1,
        onJumpToCard: () => (jumped += 1),
      }),
    ),
  );
  try {
    const currentRun = document.querySelector<HTMLElement>(
      'section[data-section="currentRun"]',
    );
    assert.notEqual(currentRun, null);
    assert.equal(currentRun?.dataset.collapsed, 'false');
    const jump = document.querySelector<HTMLButtonElement>(
      'button[data-action="jump-to-card"]',
    );
    assert.notEqual(jump, null);
    await clickElement(jump as HTMLButtonElement);
    assert.equal(jumped, 1);
  } finally {
    await mounted.unmount();
  }
});

test('当前运行只显示状态、阶段、阻塞、预算概览和定位动作，不重复步骤与 Token/费用明细', async () => {
  const policy = { maxSteps: 20, maxDurationMs: 600_000, maxTokens: 9000 };
  const snapshot = { stepsUsed: 3, durationMs: 45_000, tokensUsed: 1200, costUsed: 0.2 };
  const run = deriveRunCard({
    ...initialRunView('run-1'),
    phase: 'Acting',
    barIndex: 4,
    budget: snapshot,
    budgetPolicy: policy,
  });
  const mounted = await renderUi(
    createElement(
      RightRail,
      props({
        mode: 'explore',
        workspacePath: undefined,
        run,
        budget: { policy, snapshot },
      }),
    ),
  );
  try {
    const currentRun = document.querySelector<HTMLElement>(
      'section[data-section="currentRun"]',
    );
    const text = currentRun?.textContent ?? '';
    assert.match(text, new RegExp(T.runStatus.running));
    assert.match(text, new RegExp(T.phases[4]));
    assert.match(text, new RegExp(T.rightRail.budgetOverview));
    assert.doesNotMatch(text, new RegExp(T.runCard.currentStep));
    assert.doesNotMatch(text, new RegExp(T.budget.tokens));
    assert.doesNotMatch(text, new RegExp(T.budget.cost));
  } finally {
    await mounted.unmount();
  }
});
