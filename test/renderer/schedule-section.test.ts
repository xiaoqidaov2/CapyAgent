import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactElement } from 'react';
import type { ScheduleSummary } from '../../src/contracts/ipc.js';
import { ScheduleSection } from '../../src/renderer/components/ScheduleSection.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { byText, clickElement, renderMarkup, renderUi } from './dom.js';

/** 定时任务分区：空态、列表与取消前的二次确认。 */

const SCHEDULES: readonly ScheduleSummary[] = [
  {
    scheduleId: 'sch-1',
    name: '每日委托',
    enabled: true,
    nextRunAt: '2026-12-10T01:00:00.000Z',
    lastResult: 'succeeded',
  },
];

function section(
  overrides: {
    schedules?: readonly ScheduleSummary[];
    error?: string;
    onCancel?: (scheduleId: string) => void;
  } = {},
): ReactElement {
  return createElement(ScheduleSection, {
    schedules: overrides.schedules ?? [],
    busy: false,
    error: overrides.error,
    onCreate: () => undefined,
    onCancel: overrides.onCancel ?? (() => undefined),
  });
}

test('空列表是真实空态，创建表单字段齐全', async () => {
  const html = await renderMarkup(section());
  assert.match(html, new RegExp(T.scheduleDialog.name));
  assert.match(html, /Cron（分 时 日 月 周）/);
  assert.match(html, /Asia\/Hong_Kong/);
  assert.match(html, new RegExp(T.scheduleDialog.goalText));
  assert.match(html, new RegExp(T.scheduleDialog.empty));
});

test('已有任务显示下次时间与取消按钮', async () => {
  const html = await renderMarkup(section({ schedules: SCHEDULES }));
  assert.match(html, /每日委托/);
  assert.match(html, /下次/);
  assert.match(html, /上次：成功/);
  assert.match(html, new RegExp(T.scheduleDialog.cancelTask));
});

test('错误信息带原因显示，不伪造成功', async () => {
  const html = await renderMarkup(section({ error: '创建失败：cron 表达式不合法' }));
  assert.match(html, /role="alert"/);
  assert.match(html, /cron 表达式不合法/);
});

test('取消任务必须先确认，保留则不触发回调', async () => {
  const cancelled: string[] = [];
  const mounted = await renderUi(
    section({ schedules: SCHEDULES, onCancel: (id) => cancelled.push(id) }),
  );
  try {
    await clickElement(byText('取消任务'));
    assert.match(document.body.innerHTML, new RegExp(T.scheduleDialog.cancelTitle));
    assert.equal(cancelled.length, 0);

    await clickElement(byText(T.scheduleDialog.cancelKeep));
    assert.doesNotMatch(document.body.innerHTML, new RegExp(T.scheduleDialog.cancelTitle));
    assert.equal(cancelled.length, 0);

    await clickElement(byText('取消任务'));
    await clickElement(byText(T.scheduleDialog.cancelConfirm));
    assert.deepEqual(cancelled, ['sch-1']);
  } finally {
    await mounted.unmount();
  }
});
