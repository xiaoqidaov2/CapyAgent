import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureBoundWindow, processNameOf } from '../../src/app/bootstrap.js';
import type {
  DeviceCapabilities,
  DevicePort,
  DragOptions,
  Frame,
  InputDispatchResult,
  InputOptions,
  InputProbeResult,
  ProbePlan,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
  WindowFilter,
  WindowState,
  WindowSummary,
} from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { HostPort, LaunchResult } from '../../src/contracts/host.js';
import type { RunEvent } from '../../src/contracts/run.js';
import { FakeClock } from '../loop/fixtures.js';
import { gradientFrame, manualClock } from './readiness-frames.js';

/**
 * 启动引导（`docs/HARNESS.md` §5 第 3 项）。
 *
 * 正面：已有窗口时不重启、绑上就用；没有窗口时先启动再轮询到出现。
 * 反面：「还没出现」不能当成致命错误（否则从游戏没开开始永远起不来），
 * 但真正的设备错误必须原样冒出来，超时要给明确的错误码。
 */

const GAME_REF = { id: 'mock-game', version: '1.0.0', contentHash: 'f'.repeat(64) };

function summary(overrides: Partial<WindowSummary> = {}): WindowSummary {
  return {
    hwndHex: '0x00000000000A1B2C',
    pid: 4242,
    title: 'Mock Game',
    className: 'MockGameWindow',
    processName: 'mock-game.exe',
    clientArea: { width: 400, height: 300 },
    dpi: 96,
    minimized: false,
    ...overrides,
  };
}

function bindingOf(window: WindowSummary, bindingId: string): WindowBinding {
  return {
    bindingId,
    hwndHex: window.hwndHex,
    pid: window.pid,
    title: window.title,
    className: window.className,
    processName: window.processName,
    clientArea: { ...window.clientArea },
    dpi: window.dpi,
    windowMode: 'windowed',
    minimized: window.minimized,
    boundAt: new Date(0).toISOString(),
  };
}

type DeviceBehaviour = {
  /** 每次 `listWindows` 调用的返回；抛出 CapyAgentError 表示“没找到”。 */
  windows: () => WindowSummary[];
};

class GateDevice implements DevicePort {
  readonly calls: string[] = [];
  readonly behaviour: DeviceBehaviour;
  /** 冷启动就绪门按顺序取这些帧；空表示不该被调用。 */
  stableFrames: readonly StableFrame[] = [];
  stableCalls = 0;
  onStableCapture: (() => void) | undefined;

  /** 就绪门之后 queryWindowState 报的客户区；缺省与窗口摘要一致。 */
  liveClientArea: { width: number; height: number } | undefined;
  stateQueries = 0;

  constructor(behaviour: DeviceBehaviour) {
    this.behaviour = behaviour;
  }

  capabilities(): DeviceCapabilities {
    throw new Error('not used');
  }

  async listWindows(_filter: WindowFilter): Promise<WindowSummary[]> {
    this.calls.push('listWindows');
    return this.behaviour.windows();
  }

  async bind(target: { hwndHex: string }): Promise<WindowBinding> {
    this.calls.push(`bind:${target.hwndHex}`);
    const window = this.behaviour.windows().find((entry) => entry.hwndHex === target.hwndHex);
    if (window === undefined) throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'gone');
    return bindingOf(window, 'binding-1');
  }

  async screenshot(_opts?: ScreenshotOptions): Promise<Frame> {
    throw new Error('not used');
  }

  async screenshotStable(_opts?: StableScreenshotOptions): Promise<StableFrame> {
    this.calls.push('screenshotStable');
    this.onStableCapture?.();
    const frame = this.stableFrames[Math.min(this.stableCalls, this.stableFrames.length - 1)];
    this.stableCalls += 1;
    if (frame === undefined) throw new Error('screenshotStable was not expected here');
    return frame;
  }

  async click(_point: { x: number; y: number }, _opts: InputOptions): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async drag(
    _from: { x: number; y: number },
    _to: { x: number; y: number },
    _opts: DragOptions,
  ): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async key(_keys: string[], _opts: InputOptions): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async wait(_ms: number, _signal?: AbortSignal): Promise<void> {
    throw new Error('not used');
  }

  async queryWindowState(): Promise<WindowState> {
    this.stateQueries += 1;
    const window = this.behaviour.windows()[0];
    return {
      windowExists: window !== undefined,
      minimized: window?.minimized ?? false,
      foregroundHwndHex: window?.hwndHex ?? '0x0',
      topmost: false,
      zOrderKey: '1',
      layered: false,
      opacity: null,
      cursor: { x: 0, y: 0 },
      clientArea: this.liveClientArea ?? window?.clientArea ?? { width: 0, height: 0 },
      dpi: window?.dpi ?? 96,
      sampledAt: new Date(0).toISOString(),
    };
  }

  async probeInput(_plan: ProbePlan, _signal?: AbortSignal): Promise<InputProbeResult> {
    throw new Error('not used');
  }

  cancel(_reason: string): void {}
}

class FakeHost implements HostPort {
  launches: string[] = [];
  launchResult: LaunchResult = { pid: 4242, executable: 'mock-game.exe' };
  onLaunch: (() => void) | undefined;

  async launch(args: { executable: string }): Promise<LaunchResult> {
    this.launches.push(args.executable);
    this.onLaunch?.();
    return this.launchResult;
  }

  async runShell(): Promise<never> {
    throw new Error('not used');
  }

  async statPath(): Promise<never> {
    throw new Error('not used');
  }

  async readFile(): Promise<never> {
    throw new Error('not used');
  }

  async writeFile(): Promise<void> {
    throw new Error('not used');
  }

  async applyPatch(): Promise<never> {
    throw new Error('not used');
  }

  async deletePath(): Promise<never> {
    throw new Error('not used');
  }

  async movePath(): Promise<never> {
    throw new Error('not used');
  }

  async makeDir(): Promise<never> {
    throw new Error('not used');
  }

  async searchFiles(): Promise<never> {
    throw new Error('not used');
  }

  async listDir(): Promise<never> {
    throw new Error('not used');
  }

  async osClick(): Promise<void> {
    throw new Error('not used');
  }

  async osKey(): Promise<void> {
    throw new Error('not used');
  }

  async clipboardRead(): Promise<string> {
    throw new Error('not used');
  }

  async clipboardWrite(): Promise<void> {
    throw new Error('not used');
  }
}

function options(executable = 'C:/Games/mock-game.exe'): {
  executable: string;
  pollIntervalMs: number;
  timeoutMs: number;
  readinessTimeoutMs: number;
} {
  // 就绪门有自己的测试；窗口发现类用例把它关掉，断言只留在窗口轮询上。
  return { executable, pollIntervalMs: 1, timeoutMs: 50, readinessTimeoutMs: 0 };
}

test('an already running window is bound without launching a second instance', async () => {
  const window = summary();
  const device = new GateDevice({ windows: () => [window] });
  const host = new FakeHost();

  const result = await ensureBoundWindow({
    device,
    host,
    gameProfileRef: GAME_REF,
    options: options(),
    clock: new FakeClock(5),
    sleep: async () => undefined,
  });

  assert.equal(result.launched, false);
  assert.equal(result.binding.hwndHex, window.hwndHex);
  assert.equal(result.readiness, null, 'a reused window must not wait for readiness');
  assert.equal(device.stableCalls, 0, 'a reused window must not be screenshotted');
  assert.deepEqual(host.launches, []);
  assert.deepEqual(device.calls, ['listWindows', `bind:${window.hwndHex}`]);
});

test('a missing window is not fatal: launch, poll, then bind', async () => {
  let visible = false;
  const window = summary();
  const device = new GateDevice({
    windows: () => {
      if (!visible) throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
      return [window];
    },
  });
  const host = new FakeHost();
  host.onLaunch = () => {
    visible = true;
  };

  const result = await ensureBoundWindow({
    device,
    host,
    gameProfileRef: GAME_REF,
    options: options(),
    clock: new FakeClock(5),
    sleep: async () => undefined,
  });

  assert.equal(result.launched, true);
  assert.equal(result.binding.pid, 4242);
  assert.deepEqual(host.launches, ['C:/Games/mock-game.exe']);
  assert.deepEqual(device.calls, ['listWindows', 'listWindows', `bind:${window.hwndHex}`]);
});

test('the freshly launched pid wins when the same process name is still around', async () => {
  const stale = summary({ hwndHex: '0xDEAD', pid: 1111 });
  const fresh = summary({ hwndHex: '0xBEEF', pid: 4242 });
  let visible = false;
  const device = new GateDevice({
    windows: () => {
      if (!visible) throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
      return [stale, fresh];
    },
  });
  const host = new FakeHost();
  host.launchResult = { pid: 4242, executable: 'mock-game.exe' };
  host.onLaunch = () => {
    visible = true;
  };

  const result = await ensureBoundWindow({
    device,
    host,
    gameProfileRef: GAME_REF,
    options: options(),
    clock: new FakeClock(5),
    sleep: async () => undefined,
  });

  assert.equal(result.binding.hwndHex, fresh.hwndHex);
});

test('the window timeout carries DEVICE_WINDOW_NOT_FOUND after the declared budget', async () => {
  const device = new GateDevice({
    windows: () => {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
    },
  });
  const host = new FakeHost();
  const clock = new FakeClock(10);

  await assert.rejects(
    ensureBoundWindow({
      device,
      host,
      gameProfileRef: GAME_REF,
      options: { ...options(), timeoutMs: 30 },
      clock,
      sleep: async () => undefined,
    }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND,
  );
  assert.equal(host.launches.length, 1);
});

test('a real device error is not mistaken for “no window yet”', async () => {
  const device = new GateDevice({
    windows: () => {
      throw new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'screen capture is broken');
    },
  });
  const host = new FakeHost();

  await assert.rejects(
    ensureBoundWindow({
      device,
      host,
      gameProfileRef: GAME_REF,
      options: options(),
      clock: new FakeClock(5),
      sleep: async () => undefined,
    }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.DEVICE_CAPTURE_FAILED,
  );
  assert.deepEqual(host.launches, [], 'a broken device must not trigger a launch');
});

test('processNameOf takes the file name from either separator', () => {
  assert.equal(processNameOf('C:\\Games\\Slay\\SlayTheSpire2.exe'), 'SlayTheSpire2.exe');
  assert.equal(processNameOf('/opt/games/slay.exe'), 'slay.exe');
  assert.equal(processNameOf('slay.exe'), 'slay.exe');
});

/** 冷启动：窗口先出现，画面稍后才画好；就绪门必须挡在探测之前。 */
function coldLaunchFixture(frames: readonly StableFrame[]): {
  device: GateDevice;
  host: FakeHost;
  clock: { now(): number; advance(ms: number): void };
  events: RunEvent[];
} {
  let visible = false;
  const window = summary();
  const device = new GateDevice({
    windows: () => {
      if (!visible) throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
      return [window];
    },
  });
  device.stableFrames = frames;
  const clock = manualClock();
  device.onStableCapture = () => clock.advance(400);
  const host = new FakeHost();
  host.onLaunch = () => {
    visible = true;
  };
  return { device, host, clock, events: [] };
}

test('a cold launch waits for the picture to settle before the probe can start', async () => {
  const fixture = coldLaunchFixture([
    gradientFrame(0, 0),
    gradientFrame(255, 0),
    gradientFrame(30, 190),
    gradientFrame(31, 189),
    gradientFrame(30, 190),
    gradientFrame(31, 189),
    gradientFrame(30, 190),
  ]);
  const binding = summary().hwndHex;

  const result = await ensureBoundWindow({
    device: fixture.device,
    host: fixture.host,
    gameProfileRef: GAME_REF,
    options: { ...options(), readinessTimeoutMs: 30_000 },
    clock: fixture.clock,
    sleep: async () => undefined,
    events: { emit: (event) => fixture.events.push(event) },
    runId: 'run-cold',
  });

  assert.equal(result.readiness?.status, 'settled');
  assert.ok(
    (result.readiness?.elapsedMs ?? 0) >= 1_500,
    `settled after ${result.readiness?.elapsedMs ?? 0}ms: the quiet span was not honoured`,
  );
  assert.equal(result.readiness?.polls, fixture.device.stableCalls);
  // 绑定先完成，然后才是等画面；等待期间设备只被截图，没有收到任何输入。
  assert.deepEqual(fixture.device.calls.slice(0, 3), [
    'listWindows',
    'listWindows',
    `bind:${binding}`,
  ]);
  assert.ok(
    fixture.device.calls.slice(3).every((call) => call === 'screenshotStable'),
    `unexpected calls during the wait: ${fixture.device.calls.join(',')}`,
  );
  assert.deepEqual(
    fixture.events.map((event) => (event.type === 'window.readiness' ? event.phase : event.type)),
    ['started', 'settled'],
  );
  const [started, settled] = fixture.events;
  if (started?.type !== 'window.readiness' || settled?.type !== 'window.readiness') {
    throw new Error('the readiness events are missing');
  }
  assert.equal(started.runId, 'run-cold');
  assert.equal(started.state, 'Probing');
  assert.equal(started.elapsedMs, 0);
  assert.equal(started.polls, 0);
  assert.ok(settled.elapsedMs >= started.elapsedMs);
  assert.equal(settled.polls, fixture.device.stableCalls);
});

test('a picture that never settles records a timeout and still binds', async () => {
  const frames = [0, 1, 2, 3, 4, 5, 6, 7].map((step) =>
    gradientFrame((step * 37) % 256, (step * 91) % 256),
  );
  const fixture = coldLaunchFixture(frames);

  const result = await ensureBoundWindow({
    device: fixture.device,
    host: fixture.host,
    gameProfileRef: GAME_REF,
    options: { ...options(), readinessTimeoutMs: 2_000 },
    clock: fixture.clock,
    sleep: async () => undefined,
    events: { emit: (event) => fixture.events.push(event) },
    runId: 'run-never-ready',
  });

  assert.equal(result.readiness?.status, 'timeout', 'a timeout is a recorded outcome, not a throw');
  assert.equal(
    result.binding.pid,
    4242,
    'the binding is still usable: the probe gives the verdict',
  );
  assert.deepEqual(
    fixture.events.map((event) => (event.type === 'window.readiness' ? event.phase : event.type)),
    ['started', 'timeout'],
  );
  const ended = fixture.events.at(-1);
  if (ended?.type !== 'window.readiness') throw new Error('the timeout event is missing');
  assert.ok(ended.elapsedMs >= 2_000);
  assert.ok(ended.polls > 0);
});

test('a launched window whose geometry changes during the wait is re-bound', async () => {
  let current = summary();
  let visible = false;
  const device = new GateDevice({
    windows: () => {
      if (!visible) throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
      return [current];
    },
  });
  device.stableFrames = [
    gradientFrame(255, 0),
    gradientFrame(0, 0),
    gradientFrame(30, 190),
    gradientFrame(31, 189),
    gradientFrame(30, 190),
  ];
  const clock = manualClock();
  device.onStableCapture = () => {
    clock.advance(3_000);
    // 实测：窗口画好菜单之后客户区从 1920x1065 变成 1922x1080。绑定发生在
    // 变化之前，就绪门结束之后才读到新几何——探测必须拿到新几何的绑定。
    if (device.stableCalls >= 2) {
      current = summary({ clientArea: { width: 1922, height: 1080 } });
      device.liveClientArea = { width: 1922, height: 1080 };
    }
  };
  const host = new FakeHost();
  host.onLaunch = () => {
    visible = true;
  };

  const result = await ensureBoundWindow({
    device,
    host,
    gameProfileRef: GAME_REF,
    options: { ...options(), readinessTimeoutMs: 30_000 },
    clock,
    sleep: async () => undefined,
  });

  assert.equal(result.readiness?.status, 'settled');
  assert.equal(result.rebound, true, 'a stale geometry must be re-bound');
  assert.equal(result.binding.clientArea.width, 1922);
  assert.equal(device.stateQueries, 1);
});

test('a reused window emits no readiness event and takes no screenshot', async () => {
  const window = summary();
  const device = new GateDevice({ windows: () => [window] });
  const events: RunEvent[] = [];

  const result = await ensureBoundWindow({
    device,
    host: new FakeHost(),
    gameProfileRef: GAME_REF,
    options: { ...options(), readinessTimeoutMs: 30_000 },
    clock: new FakeClock(5),
    sleep: async () => undefined,
    events: { emit: (event) => events.push(event) },
    runId: 'run-warm',
  });

  assert.equal(result.readiness, null);
  assert.equal(device.stableCalls, 0);
  assert.deepEqual(events, []);
});

test('a launcher PID that disappears still resolves its newly created child window', async () => {
  let visible = false;
  const child = summary({ hwndHex: '0x000000000000C001', pid: 4242, title: 'Child Game' });
  const device = new GateDevice({
    windows: () => {
      if (!visible) throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
      return [child];
    },
  });
  const host = new FakeHost();
  host.launchResult = { pid: 9999, executable: 'launcher.exe' };
  host.onLaunch = () => {
    visible = true;
  };

  const result = await ensureBoundWindow({
    device,
    host,
    gameProfileRef: GAME_REF,
    options: options(),
    clock: new FakeClock(5),
    sleep: async () => undefined,
  });

  assert.equal(result.launched, true);
  assert.equal(result.binding.pid, 4242);
  assert.equal(result.binding.hwndHex, child.hwndHex);
  assert.equal(device.calls.includes('bind:0x000000000000C001'), true);
});

test('a pre-existing same-name window is never returned as a launch fallback', async () => {
  const stale = summary({ hwndHex: '0xDEAD', pid: 1111, title: 'old game' });
  let visible = false;
  const device = new GateDevice({
    windows: () => {
      if (!visible) {
        // Hidden pre-launch: not bindable yet, but its identity is in the baseline.
        return [
          summary({
            hwndHex: '0xDEAD',
            pid: 1111,
            title: 'old game',
            clientArea: { width: 0, height: 0 },
          }),
        ];
      }
      return [stale];
    },
  });
  const host = new FakeHost();
  host.launchResult = { pid: 9999, executable: 'launcher.exe' };
  host.onLaunch = () => {
    visible = true;
  };

  await assert.rejects(
    ensureBoundWindow({
      device,
      host,
      gameProfileRef: GAME_REF,
      options: { ...options(), timeoutMs: 30 },
      clock: new FakeClock(10),
      sleep: async () => undefined,
    }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND,
  );
  assert.equal(
    device.calls.some((call) => call.startsWith('bind:')),
    false,
  );
});

test('bootstrap polling is cancellable after launch', async () => {
  const controller = new AbortController();
  const device = new GateDevice({
    windows: () => {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
    },
  });
  const host = new FakeHost();

  await assert.rejects(
    ensureBoundWindow({
      device,
      host,
      gameProfileRef: GAME_REF,
      options: { ...options(), timeoutMs: 10_000 },
      clock: new FakeClock(10),
      sleep: async () => controller.abort(),
      signal: controller.signal,
    }),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_CANCELLED,
  );
  assert.equal(host.launches.length, 1);
  assert.equal(
    device.calls.some((call) => call.startsWith('bind:')),
    false,
  );
});
