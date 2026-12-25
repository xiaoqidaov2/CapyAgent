import assert from 'node:assert/strict';
import test from 'node:test';
import type { Frame, ProbeCacheKey, ProbePlan, ProbeVerifier } from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { GameProfileRef, ProbeTarget } from '../../src/contracts/game.js';
import { MockDevice } from '../../src/device/mock/mock-device.js';

/**
 * Issue #30：点击后等画面稳定再截后帧。
 *
 * 判定是「先看到变化，再连续两帧相同」；只要求与上一帧不同会在切场景动画的
 * 第一帧就返回。三种验收情况：3 帧后稳定、一直不变超时、每帧都变超时。
 */

const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

const HWND = '0x00000000000A1B2C';
const START = Date.UTC(2026, 11, 9, 9, 0, 0);

const A: readonly [number, number, number] = [10, 0, 0];
const B: readonly [number, number, number] = [20, 0, 0];
const C: readonly [number, number, number] = [30, 0, 0];

function fakeTimers(): {
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
} {
  let now = START;
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

async function boundDevice(options: {
  frames?: readonly (readonly [number, number, number])[];
}): Promise<MockDevice> {
  const timers = fakeTimers();
  const device = new MockDevice({
    clock: timers.clock,
    sleep: timers.sleep,
    ...(options.frames !== undefined ? { frameSequence: options.frames } : {}),
  });
  await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  return device;
}

test('screenshotStable returns the first repeated frame after the screen changes', async () => {
  const device = await boundDevice({ frames: [A, B, C, C] });
  await device.screenshot(); // 参考帧 A

  const frame = await device.screenshotStable();

  assert.equal(frame.stable, true);
  assert.equal(frame.observedChange, true);
  assert.equal(frame.polls, 3, 'B, C, and the repeated C');
  assert.equal(frame.elapsedMs, 80, 'two 40ms waits between three captures');
  assert.equal(frame.width, 960);
});

test('an unchanged screen times out and is marked unstable', async () => {
  const device = await boundDevice({ frames: [A, A] });
  await device.screenshot();

  const frame = await device.screenshotStable();

  assert.equal(frame.stable, false);
  assert.equal(frame.observedChange, false);
  assert.equal(frame.polls, 26);
  assert.equal(frame.elapsedMs, 1000);
});

test('a screen that keeps changing times out and is marked unstable', async () => {
  const frames = Array.from({ length: 40 }, (_, index) => [index + 1, 0, 0] as const);
  const device = await boundDevice({ frames });
  await device.screenshot();

  const frame = await device.screenshotStable();

  assert.equal(frame.stable, false);
  assert.equal(frame.observedChange, true);
  assert.equal(frame.polls, 26);
  assert.equal(frame.elapsedMs, 1000);
});

test('an aborted wait is cancelled instead of returning a fake stable frame', async () => {
  const device = await boundDevice({ frames: [A, A] });
  await device.screenshot();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    device.screenshotStable({ signal: controller.signal }),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_CANCELLED,
  );
});

/* --------------------------------------------------------- probe integration */

const TARGET: ProbeTarget = {
  description: 'settings button',
  point: { x: 0.4, y: 0.8 },
  expectChange: [],
  dangerousElementCheck: [],
  recover: { strategy: 'auto' },
};

function makeCacheKey(): ProbeCacheKey {
  return {
    schemaVersion: 1,
    gameProfileRef: GAME_REF,
    exeIdentity: { pathStem: 'mock-game.exe' },
    windowClass: 'MockGameWindow',
    windowMode: 'windowed',
    clientArea: { width: 400, height: 300 },
    dpi: 96,
    monitorTopologySignature: 'mono-1920x1080',
    maaFramework: { major: 5, minor: 14, patch: 2 },
    piVersion: '5.14.2',
    binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
    hostIntegrity: 'medium',
    gameIntegrity: 'high',
  };
}

/** 只认「后帧和点击前不同」的验证器；不会自己重截。 */
class ChangeOnlyVerifier implements ProbeVerifier {
  calls = 0;

  async verifyStateChanged(args: {
    assertions: unknown[];
    before: Frame;
    after: Frame;
  }): Promise<{ passed: boolean; results: [] }> {
    this.calls += 1;
    return { passed: args.before.contentHash !== args.after.contentHash, results: [] };
  }
}

test('probe waits for the late redraw and verifies without a stale after-frame', async () => {
  const timers = fakeTimers();
  const device = new MockDevice({
    clock: timers.clock,
    sleep: timers.sleep,
    // 点击后前三次截图还是旧画面，之后才切到设置页并停住。
    frameSequence: [A, A, A, B, B],
    verifier: new ChangeOnlyVerifier(),
  });
  const binding = await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  const plan: ProbePlan = {
    binding,
    cacheKey: makeCacheKey(),
    allowForeground: false,
    target: TARGET,
    modes: ['post_message'],
  };

  const result = await device.probeInput(plan);

  assert.equal(result.status, 'verified');
  assert.ok(result.before !== undefined);
  assert.ok(result.after !== undefined);
  assert.notEqual(result.after.frame.sha256, result.before.frame.sha256);
});
