import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import type { RunEventBatch } from '../../src/contracts/ipc.js';
import { demoRunEvents } from '../../src/main/services/demo-fixtures.js';
import { RunCard } from '../../src/renderer/components/RunCard.js';
import { applyRunBatch, initialAppState } from '../../src/renderer/state/gui-reducer.js';
import { deriveRunCard, type RunViewState } from '../../src/renderer/state/stores.js';
import { focusElement, pressKey, renderUi, settle } from './dom.js';

/**
 * Radix DropdownMenu 的键盘行为（Issue #43 阶段 B）：运行卡「更多」菜单在 Portal 中打开，
 * ↑/↓ 移动、Enter 执行、Esc 关闭，关闭后焦点回到触发器。
 */

const START = '2026-12-10T10:00:00.000Z';

function runningRun(): RunViewState {
  const started = demoRunEvents()[0];
  assert.ok(started !== undefined);
  const batch: RunEventBatch = {
    runId: 'run-menu',
    seqFrom: 1,
    seqTo: 1,
    events: [{ seq: 1, event: started }],
    emittedAt: START,
  };
  const state = applyRunBatch(initialAppState(), batch).state;
  const run = state.gui.run.runs['run-menu'];
  assert.ok(run !== undefined);
  return run;
}

test('「更多」用 Portal 菜单：方向键移动、Enter 执行中断、Esc 关闭并归还焦点', async () => {
  const run = runningRun();
  let interrupts = 0;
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
      onInterrupt: () => {
        interrupts += 1;
      },
    }),
  );

  assert.equal(document.querySelector('[role="menu"]'), null, '菜单初始不渲染');
  const trigger = document.querySelector<HTMLElement>('button[aria-label="更多"]');
  assert.ok(trigger !== null, '「更多」触发器存在');
  await focusElement(trigger);
  await pressKey(trigger, 'ArrowDown');
  await settle(20);

  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  assert.ok(menu !== null, '菜单经 Portal 进入 DOM');
  assert.equal(menu.closest('[data-card="run"]'), null, '菜单不在运行卡内部');
  assert.match(document.activeElement?.textContent ?? '', /立即中断当前步骤/);

  await pressKey(document.activeElement ?? document.body, 'ArrowDown');
  assert.match(
    document.activeElement?.textContent ?? '',
    /立即中断当前步骤/,
    '禁用的 Trace 项被跳过',
  );
  await pressKey(document.activeElement ?? document.body, 'ArrowUp');
  assert.match(document.activeElement?.textContent ?? '', /立即中断当前步骤/);

  await pressKey(document.activeElement ?? document.body, 'Enter');
  await settle(20);
  assert.equal(interrupts, 1, 'Enter 执行「立即中断当前步骤」');
  assert.equal(document.querySelector('[role="menu"]'), null, '执行后菜单关闭');
  assert.equal(document.activeElement, trigger, '焦点回到「更多」');

  await pressKey(trigger, 'ArrowDown');
  await settle(20);
  assert.ok(document.querySelector('[role="menu"]') !== null);
  await pressKey(document, 'Escape');
  await settle(20);
  assert.equal(document.querySelector('[role="menu"]'), null, 'Esc 关闭');
  assert.equal(document.activeElement, trigger, 'Esc 后焦点回到触发器');

  await mounted.unmount();
});
