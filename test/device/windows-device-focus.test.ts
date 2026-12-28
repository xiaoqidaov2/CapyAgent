import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { solidPng } from '../../src/device/mock/mock-device.js';
import { MockFocusRecovery } from '../../src/device/mock/mock-focus.js';
import type { WindowFacts, WindowQueryBackend } from '../../src/device/windows/win32-query.js';
import {
  type BoundController,
  type Win32BindingLayer,
  WindowsDevice,
} from '../../src/device/windows/windows-device.js';

/**
 * Issue #94 / TRD §6.4：焦点守卫按输入模式判定。
 *
 * - `foreground` 依赖系统前台焦点：焦点在别处时 `not_sent`，且不得调用发送；
 * - `post_message` / `send_message_with_window_pos` 是后台投递：焦点在别处仍 `sent`；
 * - 目标丢失 / 最小化：发送前确定未发送，`not_sent`；
 * - 只读查询不可用时前台模式 fail-closed。
 */

const HWND = '0x00012345';
const OTHER_HWND = '0x00099999';
const CLIENT = { width: 1920, height: 1013 };
const FRAME = solidPng(CLIENT.width, CLIENT.height, [24, 24, 24]);
const NOW = Date.UTC(2026, 11, 11, 9, 0, 0);

const TARGET = {
  gameProfileRef: {
    id: 'slay-the-spire-2',
    version: '1.0.0',
    contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  },
  hwndHex: HWND,
};

function windowFacts(overrides: Partial<WindowFacts> = {}): WindowFacts {
  return {
    exists: true,
    pid: 4242,
    title: '杀戮尖塔 2',
    className: 'UnityWndClass',
    clientArea: { ...CLIENT },
    dpi: 96,
    minimized: false,
    visible: true,
    toolWindow: false,
    topmost: false,
    layered: false,
    opacity: null,
    hasCaption: true,
    foregroundHwndHex: HWND,
    prevHwndHex: null,
    nextHwndHex: null,
    cursor: { x: 0, y: 0 },
    processName: 'SlayTheSpire2.exe',
    processStartedAt: '2026-12-10T09:00:00.000Z',
    exePath: null,
    exeVersion: null,
    integrity: 'medium',
    monitor: null,
    ...overrides,
  };
}

class MutableQuery implements WindowQueryBackend {
  constructor(private facts: WindowFacts | null) {}
  calls = 0;

  setFacts(facts: WindowFacts | null): void {
    this.facts = facts;
  }

  async query(): Promise<WindowFacts | null> {
    this.calls += 1;
    return this.facts;
  }

  async close(): Promise<void> {}
}

class RecordingController implements BoundController {
  readonly clicks: { x: number; y: number }[] = [];
  connected = 0;

  async connect(): Promise<void> {
    this.connected += 1;
  }

  async screencap(): Promise<Uint8Array> {
    return FRAME;
  }

  resolution(): { width: number; height: number } | null {
    return null;
  }

  async click(x: number, y: number): Promise<void> {
    this.clicks.push({ x, y });
  }

  async swipe(): Promise<void> {}

  async touchDrag(): Promise<void> {}

  async keyDown(): Promise<void> {}

  async keyUp(): Promise<void> {}

  async relativeMove(): Promise<void> {}

  async scroll(): Promise<void> {}

  destroy(): void {}
}

function makeDevice(
  controller: RecordingController,
  query: MutableQuery,
  focus: MockFocusRecovery = new MockFocusRecovery(),
): WindowsDevice {
  const binding: Win32BindingLayer = {
    environment: () => ({
      maa: { major: 5, minor: 14, patch: 2 },
      piVersion: '1.8.0',
      binding: { package: 'test-binding', version: '0.0.0' },
      windowsBuild: '10.0.26200',
    }),
    find: async () => [
      { rawHandle: 'raw-1', hwndHex: HWND, className: 'UnityWndClass', title: '杀戮尖塔 2' },
    ],
    create: () => controller,
  };
  return new WindowsDevice({
    binding,
    query,
    focus,
    clock: () => NOW,
    blackFrameFallback: false,
    selfPid: 1,
  });
}

async function boundDevice(focus?: MockFocusRecovery): Promise<{
  device: WindowsDevice;
  controller: RecordingController;
  query: MutableQuery;
  focus: MockFocusRecovery;
}> {
  const query = new MutableQuery(windowFacts());
  const controller = new RecordingController();
  const recovery = focus ?? new MockFocusRecovery();
  const device = makeDevice(controller, query, recovery);
  await device.bind(TARGET);
  await device.screenshot();
  return { device, controller, query, focus: recovery };
}

test('post_message sends when focus is on another window and never recovers focus', async () => {
  const { device, controller, query, focus } = await boundDevice();
  query.setFacts(windowFacts({ foregroundHwndHex: OTHER_HWND }));

  const result = await device.click({ x: 0.25, y: 0.5 }, { mode: 'post_message' });

  assert.equal(result.outcome, 'sent');
  assert.equal(result.dispatched, true);
  assert.deepEqual(result.point, { x: 480, y: 507 });
  assert.deepEqual(controller.clicks, [{ x: 480, y: 507 }]);
  assert.deepEqual(focus.calls, []);
});

test('send_message_with_window_pos also ignores focus and never recovers', async () => {
  const { device, controller, query, focus } = await boundDevice();
  query.setFacts(windowFacts({ foregroundHwndHex: OTHER_HWND }));

  const result = await device.click({ x: 0.5, y: 0.5 }, { mode: 'send_message_with_window_pos' });

  assert.equal(result.outcome, 'sent');
  assert.equal(controller.clicks.length, 1);
  assert.deepEqual(focus.calls, []);
});

test('foreground recovers focus once and sends after the window is foreground', async () => {
  let queryRef: MutableQuery | undefined;
  const focus = new MockFocusRecovery({
    recovered: true,
    onRecover: () => queryRef?.setFacts(windowFacts()),
  });
  const { device, controller, query } = await boundDevice(focus);
  queryRef = query;
  query.setFacts(windowFacts({ foregroundHwndHex: OTHER_HWND }));

  const result = await device.click(
    { x: 0.5, y: 0.5 },
    {
      mode: 'foreground',
      foregroundConsent: { grantedAt: new Date(NOW).toISOString(), scope: 'test' },
    },
  );

  assert.equal(result.outcome, 'sent');
  assert.equal(result.dispatched, true);
  assert.deepEqual(focus.calls, [HWND]);
  assert.deepEqual(controller.clicks, [{ x: 960, y: 507 }]);
  // bind 一次 + 截图前校验一次 + 发送前一次 + 恢复后重查一次。
  assert.equal(query.calls, 4);
});

test('foreground returns not_sent without sending when recovery fails', async () => {
  const { device, controller, query, focus } = await boundDevice();
  query.setFacts(windowFacts({ foregroundHwndHex: OTHER_HWND }));

  const result = await device.click(
    { x: 0.5, y: 0.5 },
    {
      mode: 'foreground',
      foregroundConsent: { grantedAt: new Date(NOW).toISOString(), scope: 'test' },
    },
  );

  assert.equal(result.outcome, 'not_sent');
  assert.equal(result.dispatched, false);
  assert.equal(result.errorCode, ERROR.DEVICE_INPUT_UNAVAILABLE);
  assert.deepEqual(focus.calls, [HWND]);
  assert.deepEqual(controller.clicks, []);
});

test('foreground stays not_sent when focus is still elsewhere after recovery', async () => {
  const focus = new MockFocusRecovery({ recovered: true });
  const { device, controller, query } = await boundDevice(focus);
  query.setFacts(windowFacts({ foregroundHwndHex: OTHER_HWND }));

  const result = await device.click(
    { x: 0.5, y: 0.5 },
    {
      mode: 'foreground',
      foregroundConsent: { grantedAt: new Date(NOW).toISOString(), scope: 'test' },
    },
  );

  assert.equal(result.outcome, 'not_sent');
  assert.equal(result.dispatched, false);
  assert.equal(result.errorCode, ERROR.DEVICE_INPUT_UNAVAILABLE);
  assert.deepEqual(focus.calls, [HWND]);
  assert.deepEqual(controller.clicks, []);
});

test('foreground without consent throws before any recovery attempt', async () => {
  const { device, controller, focus } = await boundDevice();

  await assert.rejects(
    device.click({ x: 0.5, y: 0.5 }, { mode: 'foreground' }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
  );

  assert.deepEqual(focus.calls, []);
  assert.deepEqual(controller.clicks, []);
});

test('foreground sends without recovery when the bound window holds focus', async () => {
  const { device, controller, focus } = await boundDevice();

  const result = await device.click(
    { x: 0.75, y: 0.25 },
    {
      mode: 'foreground',
      foregroundConsent: { grantedAt: new Date(NOW).toISOString(), scope: 'test' },
    },
  );

  assert.equal(result.outcome, 'sent');
  assert.deepEqual(controller.clicks, [{ x: 1440, y: 253 }]);
  assert.deepEqual(focus.calls, []);
});

test('minimized target returns not_sent without calling send or recovery', async () => {
  const { device, controller, query, focus } = await boundDevice();
  query.setFacts(windowFacts({ minimized: true }));

  const result = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });

  assert.equal(result.outcome, 'not_sent');
  assert.equal(result.dispatched, false);
  assert.equal(result.errorCode, ERROR.DEVICE_INPUT_UNAVAILABLE);
  assert.deepEqual(controller.clicks, []);
  assert.deepEqual(focus.calls, []);
});

test('lost target returns not_sent without calling send or recovery', async () => {
  const { device, controller, query, focus } = await boundDevice();
  query.setFacts({ ...windowFacts(), exists: false });

  const result = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });

  assert.equal(result.outcome, 'not_sent');
  assert.equal(result.dispatched, false);
  assert.equal(result.errorCode, ERROR.DEVICE_WINDOW_LOST);
  assert.deepEqual(controller.clicks, []);
  assert.deepEqual(focus.calls, []);
});

test('foreground fails closed without recovery when the read-only query is unavailable', async () => {
  const { device, controller, query, focus } = await boundDevice();
  query.setFacts(null);

  const result = await device.click(
    { x: 0.5, y: 0.5 },
    {
      mode: 'foreground',
      foregroundConsent: { grantedAt: new Date(NOW).toISOString(), scope: 'test' },
    },
  );

  assert.equal(result.outcome, 'not_sent');
  assert.equal(result.dispatched, false);
  assert.deepEqual(controller.clicks, []);
  assert.deepEqual(focus.calls, []);
});

test('anchored_touch has no focus gate and never recovers focus', async () => {
  const { device, controller, query, focus } = await boundDevice();
  query.setFacts(windowFacts({ foregroundHwndHex: OTHER_HWND }));

  const result = await device.click({ x: 0.5, y: 0.5 }, { mode: 'anchored_touch' });

  assert.equal(result.outcome, 'sent');
  assert.equal(controller.clicks.length, 1);
  assert.deepEqual(focus.calls, []);
});
