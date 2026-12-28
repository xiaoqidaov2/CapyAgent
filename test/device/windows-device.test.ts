import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { WindowFacts, WindowQueryBackend } from '../../src/device/windows/win32-query.js';
import { type Win32BindingLayer, WindowsDevice } from '../../src/device/windows/windows-device.js';

/**
 * `queryWindowState` 外层预算回归（冷机首查询）。
 *
 * 内层 `Win32Query` 单次查询预算已是 10s，但外层默认值曾停在 2000ms：冷机首查询
 * 要先等 PowerShell 宿主启动/重启，2s 处先抛 `DEVICE_TIMEOUT`，内层 10s 永远等不到
 * 结果。这里用假绑定层 + 假查询模拟 2.5s 才返回的查询，默认预算必须容纳它。
 *
 * 红检：把 `DEFAULT_TIMEOUTS.queryWindowState` 改回 2000，本测试必然失败。
 * 时间由 `t.mock.timers` 驱动，不消耗真实墙钟。
 */

const FIXED_NOW = Date.UTC(2026, 11, 10, 10, 0, 0);
const HWND_HEX = '0x00012345';
const COLD_QUERY_MS = 2500;
const TARGET = {
  gameProfileRef: {
    id: 'slay-the-spire-2',
    version: '1.0.0',
    contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  },
  hwndHex: HWND_HEX,
};

function windowFacts(overrides: Partial<WindowFacts> = {}): WindowFacts {
  return {
    exists: true,
    pid: 4242,
    title: '杀戮尖塔 2',
    className: 'UnityWndClass',
    clientArea: { width: 1920, height: 1013 },
    dpi: 96,
    minimized: false,
    visible: true,
    toolWindow: false,
    topmost: false,
    layered: false,
    opacity: null,
    hasCaption: true,
    foregroundHwndHex: '0x00000000',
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

/**
 * 第 1 次查询（`bind` 校验）立即返回；之后的查询模拟冷机首请求：
 * `coldMs` 之后才返回事实，`coldMs` 为 `null` 时永不返回。
 */
class ColdStartQuery implements WindowQueryBackend {
  calls = 0;

  constructor(private readonly coldMs: number | null) {}

  async query(): Promise<WindowFacts | null> {
    this.calls += 1;
    if (this.calls > 1) {
      const { promise, resolve } = Promise.withResolvers<void>();
      if (this.coldMs !== null) {
        setTimeout(resolve, this.coldMs);
      }
      await promise;
    }
    return windowFacts();
  }

  async close(): Promise<void> {}
}

const bindingLayer: Win32BindingLayer = {
  environment: () => ({
    maa: { major: 5, minor: 14, patch: 2 },
    piVersion: '1.8.0',
    binding: { package: 'test-binding', version: '0.0.0' },
    windowsBuild: '10.0.26200',
  }),
  find: async () => [
    { rawHandle: 'raw-1', hwndHex: HWND_HEX, className: 'UnityWndClass', title: '杀戮尖塔 2' },
  ],
  create: () => {
    throw new Error('queryWindowState 不应创建控制器');
  },
};

function makeDevice(query: WindowQueryBackend): WindowsDevice {
  return new WindowsDevice({
    binding: bindingLayer,
    query,
    clock: () => FIXED_NOW,
    selfPid: 1,
  });
}

test('queryWindowState 默认预算覆盖冷机首查询：2.5s 才返回也应成功', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const query = new ColdStartQuery(COLD_QUERY_MS);
  const device = makeDevice(query);
  await device.bind(TARGET);
  assert.equal(query.calls, 1);

  const pending = device.queryWindowState();
  // 旧的 2s 预算会在这里先抛 DEVICE_TIMEOUT；新预算必须继续等。
  t.mock.timers.tick(2000);
  t.mock.timers.tick(COLD_QUERY_MS - 2000);

  const state = await pending;
  assert.equal(query.calls, 2);
  assert.equal(state.windowExists, true);
  assert.deepEqual(state.clientArea, { width: 1920, height: 1013 });
  assert.equal(state.sampledAt, new Date(FIXED_NOW).toISOString());
});

test('queryWindowState 对无应答查询仍在 40s 预算处报 DEVICE_TIMEOUT', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const device = makeDevice(new ColdStartQuery(null));
  await device.bind(TARGET);

  const pending = device.queryWindowState();
  t.mock.timers.tick(40_000);

  await assert.rejects(
    pending,
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_TIMEOUT &&
      /queryWindowState timed out after 40000ms/.test(error.message),
  );
});
