import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProbeCacheKey, ProbePlan } from '../../src/contracts/device.js';
import type { GameProfileRef, ProbeTarget } from '../../src/contracts/game.js';
import { FakeProbeVerifier, solidPng } from '../../src/device/mock/mock-device.js';
import type { WindowFacts, WindowQueryBackend } from '../../src/device/windows/win32-query.js';
import {
  type BoundController,
  type RawWindow,
  type Win32BindingLayer,
  WindowsDevice,
} from '../../src/device/windows/windows-device.js';

/**
 * Issue #101：真实实现（`WindowsDevice.runProbe`）必须在 `verified` 后调用 recover。
 *
 * 不是重复验证恢复策略细节（那在 `probe-recovery.test.ts` 用 MockDevice 覆盖），
 * 而是证明生产适配器确实接上了共享恢复逻辑：探测点击 → 断言通过 → 返回前再点
 * `restorePoint`。
 */

const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

const HWND = '0x00012345';
const NOW = Date.UTC(2026, 11, 11, 8, 0, 0);
const WIDTH = 400;
const HEIGHT = 300;
const MAIN_MENU: readonly [number, number, number] = [10, 0, 0];
const SETTINGS: readonly [number, number, number] = [20, 0, 0];
const RESTORE_POINT = { x: 0.046, y: 0.727 };

class Frames implements BoundController {
  index = 0;
  readonly clicks: { x: number; y: number }[] = [];
  readonly keys: number[] = [];
  private readonly sequence = [MAIN_MENU, MAIN_MENU, SETTINGS, SETTINGS, MAIN_MENU, MAIN_MENU];

  async connect(): Promise<void> {}

  async screencap(): Promise<Uint8Array> {
    const rgb = this.sequence[Math.min(this.index, this.sequence.length - 1)] ?? MAIN_MENU;
    this.index += 1;
    return solidPng(WIDTH, HEIGHT, rgb);
  }

  resolution(): { width: number; height: number } {
    return { width: WIDTH, height: HEIGHT };
  }

  async click(x: number, y: number): Promise<void> {
    this.clicks.push({ x, y });
  }

  async swipe(): Promise<void> {}

  async touchDrag(): Promise<void> {}

  async keyDown(virtualKey: number): Promise<void> {
    this.keys.push(virtualKey);
  }

  async keyUp(): Promise<void> {}

  async relativeMove(): Promise<void> {}

  async scroll(): Promise<void> {}

  destroy(): void {}
}

function facts(): WindowFacts {
  return {
    exists: true,
    pid: 4242,
    title: 'Mock Game',
    className: 'MockGameWindow',
    clientArea: { width: WIDTH, height: HEIGHT },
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
    processName: 'mock-game.exe',
    processStartedAt: '2026-12-11T07:00:00.000Z',
    exePath: null,
    exeVersion: null,
    integrity: 'medium',
    monitor: { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, primary: true },
  };
}

class FakeQuery implements WindowQueryBackend {
  async query(): Promise<WindowFacts | null> {
    return facts();
  }

  async close(): Promise<void> {}
}

function makeCacheKey(): ProbeCacheKey {
  return {
    schemaVersion: 1,
    gameProfileRef: GAME_REF,
    exeIdentity: { pathStem: 'mock-game.exe' },
    windowClass: 'MockGameWindow',
    windowMode: 'windowed',
    clientArea: { width: WIDTH, height: HEIGHT },
    dpi: 96,
    monitorTopologySignature: 'mono-1920x1080',
    maaFramework: { major: 5, minor: 14, patch: 2 },
    piVersion: '5.14.2',
    binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
    hostIntegrity: 'medium',
    gameIntegrity: 'high',
  };
}

test('WindowsDevice runs restore_click after a verified probe', async () => {
  const frames = new Frames();
  const raw: RawWindow = {
    rawHandle: 'raw-1',
    hwndHex: HWND,
    className: 'MockGameWindow',
    title: 'Mock Game',
  };
  const binding: Win32BindingLayer = {
    environment: () => ({
      maa: { major: 5, minor: 14, patch: 2 },
      piVersion: '5.14.2',
      binding: { package: 'test-binding', version: '0.0.0' },
      windowsBuild: '10.0.26100',
    }),
    find: async () => [raw],
    create: () => frames,
  };
  const verifier = new FakeProbeVerifier({ passed: true });
  const device = new WindowsDevice({
    binding,
    query: new FakeQuery(),
    clock: () => NOW,
    selfPid: 1,
    verifier,
    // 纯色假帧会被黑帧回退当成 uniform；测试只关心恢复时序，关掉回退。
    blackFrameFallback: false,
  });
  const target = await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  const probeTarget: ProbeTarget = {
    description: 'open settings',
    point: { x: 0.4, y: 0.6 },
    expectChange: [],
    dangerousElementCheck: [],
    recover: { strategy: 'restore_click', restorePoint: RESTORE_POINT, timeoutMs: 5000 },
  };
  const plan: ProbePlan = {
    binding: target,
    cacheKey: makeCacheKey(),
    allowForeground: false,
    target: probeTarget,
    modes: ['post_message'],
  };

  const result = await device.probeInput(plan);

  assert.equal(result.status, 'verified');
  assert.deepEqual(result.recovery, {
    attempted: true,
    recovered: true,
    strategy: 'restore_click',
  });
  assert.equal(frames.clicks.length, 2, 'probe click plus restore click');
  assert.deepEqual(frames.clicks[1], {
    x: Math.round(RESTORE_POINT.x * WIDTH),
    y: Math.round(RESTORE_POINT.y * HEIGHT),
  });
  assert.equal(frames.keys.length, 0);
  assert.equal(verifier.calls.length, 1);

  await device.dispose();
});
