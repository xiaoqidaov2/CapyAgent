import assert from 'node:assert/strict';
import test from 'node:test';
import { claimTargetWindow } from '../../src/app/target-resolver.js';
import type { WindowBinding } from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { GameProfileRef } from '../../src/contracts/game.js';
import type { TargetCandidate } from '../../src/contracts/run-context.js';
import { solidPng } from '../../src/device/mock/mock-device.js';
import type { WindowFacts, WindowQueryBackend } from '../../src/device/windows/win32-query.js';
import {
  type BoundController,
  type RawWindow,
  type Win32BindingLayer,
  WindowsDevice,
} from '../../src/device/windows/windows-device.js';

const NOW = Date.UTC(2026, 11, 25, 9, 0, 0);
const PROFILE: GameProfileRef = {
  id: 'slay-the-spire-2',
  version: '1.0.0',
  contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
};
const CLIENT = { width: 1920, height: 1013 };
const FRAME = solidPng(CLIENT.width, CLIENT.height, [40, 70, 100]);

const WINDOW_A = {
  rawHandle: 'raw-a',
  hwndHex: '0x0000a001',
  pid: 4242,
  className: 'WindowAClass',
  title: 'Window A',
  processName: 'WindowA.exe',
  processStartedAt: '2026-12-25T08:00:00.000Z',
};
const WINDOW_B = {
  rawHandle: 'raw-b',
  hwndHex: '0x0000b002',
  pid: 4343,
  className: 'WindowBClass',
  title: 'Window B',
  processName: 'WindowB.exe',
  processStartedAt: '2026-12-25T08:01:00.000Z',
};

type WindowSpec = typeof WINDOW_A;

function windowFacts(spec: WindowSpec, overrides: Partial<WindowFacts> = {}): WindowFacts {
  return {
    exists: true,
    pid: spec.pid,
    title: spec.title,
    className: spec.className,
    clientArea: { ...CLIENT },
    dpi: 96,
    minimized: false,
    visible: true,
    toolWindow: false,
    topmost: false,
    layered: false,
    opacity: null,
    hasCaption: true,
    foregroundHwndHex: spec.hwndHex,
    prevHwndHex: null,
    nextHwndHex: null,
    cursor: { x: 0, y: 0 },
    processName: spec.processName,
    processStartedAt: spec.processStartedAt,
    exePath: null,
    exeVersion: null,
    integrity: 'medium',
    monitor: null,
    ...overrides,
  };
}

function candidate(spec: WindowSpec): TargetCandidate {
  return {
    id: `target-${spec.rawHandle}`,
    kind: 'window',
    hwndHex: spec.hwndHex,
    pid: spec.pid,
    processName: spec.processName,
    className: spec.className,
    title: spec.title,
    authorized: true,
  };
}

function identity(spec: WindowSpec, overrides: { pid?: number } = {}) {
  return {
    hwndHex: spec.hwndHex,
    pid: overrides.pid ?? spec.pid,
    processName: spec.processName,
    className: spec.className,
    processStartedAt: spec.processStartedAt,
  };
}

type QueryGate = {
  readonly started: Promise<void>;
  readonly release: () => void;
};
type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
};

class BindingQuery implements WindowQueryBackend {
  private readonly facts = new Map<string, WindowFacts>();
  private nextGate:
    | {
        hwndHex: string;
        started: Deferred<void>;
        result: Deferred<WindowFacts | null>;
      }
    | undefined;

  constructor(specs: readonly WindowSpec[]) {
    for (const spec of specs) this.facts.set(spec.hwndHex, windowFacts(spec));
  }

  setFacts(hwndHex: string, facts: WindowFacts): void {
    this.facts.set(hwndHex, facts);
  }

  holdNext(hwndHex: string): QueryGate {
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<WindowFacts | null>();
    this.nextGate = { hwndHex, started, result };
    return {
      started: started.promise,
      release: () => result.resolve(this.facts.get(hwndHex) ?? null),
    };
  }

  async query(hwndHex: string): Promise<WindowFacts | null> {
    const gate = this.nextGate;
    if (gate !== undefined && gate.hwndHex === hwndHex) {
      this.nextGate = undefined;
      gate.started.resolve(undefined);
      return gate.result.promise;
    }
    return this.facts.get(hwndHex) ?? null;
  }

  async close(): Promise<void> {}
}

class FixtureController implements BoundController {
  readonly clicks: { x: number; y: number }[] = [];
  screencapCount = 0;
  private nextCapture:
    | {
        started: Deferred<void>;
        result: Deferred<Uint8Array>;
      }
    | undefined;

  holdNextCapture(): QueryGate {
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<Uint8Array>();
    this.nextCapture = { started, result };
    return { started: started.promise, release: () => result.resolve(FRAME) };
  }

  async connect(): Promise<void> {}

  async screencap(): Promise<Uint8Array> {
    this.screencapCount += 1;
    const gate = this.nextCapture;
    if (gate === undefined) return FRAME;
    this.nextCapture = undefined;
    gate.started.resolve(undefined);
    return gate.result.promise;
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

function makeFixture(): {
  device: WindowsDevice;
  query: BindingQuery;
  controllers: Map<string, FixtureController>;
} {
  const query = new BindingQuery([WINDOW_A, WINDOW_B]);
  const controllers = new Map<string, FixtureController>();
  const rawWindows: RawWindow[] = [WINDOW_A, WINDOW_B].map((spec) => ({
    rawHandle: spec.rawHandle,
    hwndHex: spec.hwndHex,
    className: spec.className,
    title: spec.title,
  }));
  const binding: Win32BindingLayer = {
    environment: () => ({
      maa: { major: 5, minor: 14, patch: 2 },
      piVersion: '1.8.0',
      binding: { package: 'test-binding', version: '0.0.0' },
      windowsBuild: '10.0.26200',
    }),
    find: async () => rawWindows,
    create: (handle) => {
      const controller = new FixtureController();
      controllers.set(handle, controller);
      return controller;
    },
  };
  const device = new WindowsDevice({
    binding,
    query,
    clock: () => NOW,
    blackFrameFallback: false,
    selfPid: 1,
  });
  return { device, query, controllers };
}

function assertActive(device: WindowsDevice, binding: WindowBinding): void {
  const method = Reflect.get(device, 'assertActiveBinding');
  if (typeof method !== 'function') {
    assert.fail('WindowsDevice must expose assertActiveBinding');
  }
  method.call(device, binding);
}

function isBindingMismatch(error: unknown): error is CapyAgentError {
  return error instanceof CapyAgentError && error.code === ERROR.DEVICE_BINDING_MISMATCH;
}

function assertInactive(device: WindowsDevice, binding: WindowBinding): void {
  assert.throws(() => assertActive(device, binding), isBindingMismatch);
}

test('target discovery returns a live binding and a failed B claim cannot observe through A', async () => {
  const { device, controllers } = makeFixture();
  const bindingA = await claimTargetWindow({
    device,
    candidate: candidate(WINDOW_A),
    gameProfileRef: PROFILE,
    verifyIdentity: async () => identity(WINDOW_A),
  });
  assertActive(device, bindingA);

  let verification = 0;
  await assert.rejects(
    claimTargetWindow({
      device,
      candidate: candidate(WINDOW_B),
      gameProfileRef: PROFILE,
      verifyIdentity: async () => {
        verification += 1;
        return verification === 1 ? identity(WINDOW_B) : identity(WINDOW_B, { pid: 9999 });
      },
    }),
    isBindingMismatch,
  );

  assertInactive(device, bindingA);
  await assert.rejects(async () => {
    assertActive(device, bindingA);
    await device.screenshot();
  }, isBindingMismatch);
  assert.equal(controllers.get(WINDOW_B.rawHandle)?.screencapCount ?? 0, 0);
});

test('same-handle rebind creates a new binding identity and input rejects a replaced process', async () => {
  const { device, query, controllers } = makeFixture();
  const first = await device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_A.hwndHex });
  const second = await device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_A.hwndHex });

  assert.notEqual(first.bindingId, second.bindingId);
  assertInactive(device, first);
  assertActive(device, second);

  query.setFacts(
    WINDOW_A.hwndHex,
    windowFacts(WINDOW_A, {
      pid: 5252,
      processStartedAt: '2026-12-25T08:02:00.000Z',
    }),
  );
  await assert.rejects(
    device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' }),
    isBindingMismatch,
  );
  assertInactive(device, second);
  assert.equal(controllers.get(WINDOW_A.rawHandle)?.clicks.length ?? 0, 0);
});

test('queryWindowState rejects replacement identity and invalidates the prior read binding', async () => {
  const { device, query } = makeFixture();
  const binding = await device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_A.hwndHex });
  query.setFacts(
    WINDOW_A.hwndHex,
    windowFacts(WINDOW_A, {
      pid: 5252,
      processStartedAt: '2026-12-25T08:02:00.000Z',
    }),
  );

  await assert.rejects(device.queryWindowState(), isBindingMismatch);
  assertInactive(device, binding);
});

test('a same-handle failed rebind retires the prior process binding', async () => {
  const { device, query } = makeFixture();
  const bindingA = await device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_A.hwndHex });
  query.setFacts(
    WINDOW_A.hwndHex,
    windowFacts(WINDOW_A, {
      pid: 5252,
      processStartedAt: '2026-12-25T08:02:00.000Z',
    }),
  );

  await assert.rejects(
    device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_A.hwndHex }),
    isBindingMismatch,
  );
  assertInactive(device, bindingA);
  await assert.rejects(device.screenshot(), isBindingMismatch);
});

test('an in-flight capture is discarded when a different window is rebound', async () => {
  const { device, controllers } = makeFixture();
  const bindingA = await device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_A.hwndHex });
  await device.screenshot();
  assertActive(device, bindingA);

  const controllerA = controllers.get(WINDOW_A.rawHandle);
  assert.ok(controllerA);
  const gate = controllerA.holdNextCapture();
  const pendingCapture = device.screenshot();
  await gate.started;
  const bindingB = await device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_B.hwndHex });
  gate.release();

  await assert.rejects(pendingCapture, isBindingMismatch);
  assertInactive(device, bindingA);
  assertActive(device, bindingB);
  assert.equal(controllers.get(WINDOW_B.rawHandle)?.screencapCount ?? 0, 0);
});

test('cancellation disconnects the active binding', async () => {
  const { device } = makeFixture();
  const binding = await device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_A.hwndHex });

  device.cancel('shutdown');

  assertInactive(device, binding);
});

test('dispose disconnects the device and invalidates its previously active binding', async () => {
  const { device } = makeFixture();
  const binding = await device.bind({ gameProfileRef: PROFILE, hwndHex: WINDOW_A.hwndHex });

  await device.dispose();

  assertInactive(device, binding);
});
