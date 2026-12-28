import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { InputMode, ProbeCacheKey, ProbePlan } from '../../src/contracts/device.js';
import type { ErrorCode } from '../../src/contracts/errors.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { GameProfileRef, ProbeTarget } from '../../src/contracts/game.js';
import {
  FakeProbeVerifier,
  hashProbeCacheKey,
  MockDevice,
} from '../../src/device/mock/mock-device.js';

const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

const HWND = '0x00000000000A1B2C';
const START = Date.UTC(2026, 11, 8, 7, 30, 0);

function fixedClock(): { now: () => number; advance: (ms: number) => void } {
  let current = START;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function makeCacheKey(overrides: Partial<ProbeCacheKey> = {}): ProbeCacheKey {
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
    ...overrides,
  };
}

const TARGET: ProbeTarget = {
  description: 'reversible mock toggle',
  point: { x: 0.4, y: 0.6 },
  expectChange: [],
  dangerousElementCheck: [],
  recover: { strategy: 'auto' },
};

async function expectCode(
  promise: Promise<unknown>,
  code: ErrorCode,
  detail?: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CapyAgentError, 'expected a CapyAgentError');
    assert.equal(error.code, code);
    if (detail !== undefined) assert.equal(error.detail, detail);
    return true;
  });
}

async function planFor(
  device: MockDevice,
  target: ProbeTarget | undefined,
  modes?: InputMode[],
): Promise<ProbePlan> {
  const binding = await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  return {
    binding,
    cacheKey: makeCacheKey(),
    allowForeground: false,
    ...(target !== undefined ? { target } : {}),
    ...(modes !== undefined ? { modes } : {}),
  };
}

test('probe target schema validates assertions through the lazy workflow link', async () => {
  // Dynamic import: run after mock-device has settled the workflow ↔ game cycle.
  const { probeTargetSchema } = await import('../../src/contracts/game.js');
  const target = probeTargetSchema.parse({
    ...TARGET,
    expectChange: [
      {
        kind: 'element',
        state: 'appears',
        target: { strategy: 'normalized', x: 0.5, y: 0.5 },
      },
    ],
  });
  assert.equal(target.expectChange.length, 1);
});

test('bind pins hwnd, pid, class and client area; mismatches are rejected', async () => {
  const device = new MockDevice({ clock: fixedClock().now });

  const binding = await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  assert.equal(binding.pid, 4242);
  assert.equal(binding.className, 'MockGameWindow');
  assert.deepEqual(binding.clientArea, { width: 400, height: 300 });
  assert.equal(binding.windowMode, 'windowed');
  assert.equal(binding.bindingId, 'mock-binding-1');
  assert.equal(device.callsLog[0]?.method, 'bind');

  await expectCode(
    device.bind({
      gameProfileRef: GAME_REF,
      hwndHex: HWND,
      expected: { processName: 'other.exe' },
    }),
    ERROR.DEVICE_BINDING_MISMATCH,
  );
  await expectCode(
    device.bind({ gameProfileRef: GAME_REF, hwndHex: '0x0000000000000001' }),
    ERROR.DEVICE_WINDOW_NOT_FOUND,
  );
});

test('screenshot returns a valid PNG, hashes the bytes and keeps the full input space for ROI', async () => {
  const device = new MockDevice({ clock: fixedClock().now });

  const frame = await device.screenshot();
  assert.equal(frame.mime, 'image/png');
  assert.deepEqual([...frame.data.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(frame.width, 960);
  assert.equal(frame.height, 720);
  assert.equal(frame.mode, 'frame_pool');
  assert.equal(frame.space, 'screenshot');
  assert.equal(frame.contentHash, createHash('sha256').update(frame.data).digest('hex'));

  const roi = await device.screenshot({ region: { x: 0, y: 0, width: 0.5, height: 0.5 } });
  assert.equal(roi.width, 480);
  assert.equal(roi.height, 360);

  const click = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });
  assert.deepEqual(click.point, { x: 480, y: 360 });
});

test('screenshot faults surface as capture and timeout errors', async () => {
  const device = new MockDevice({
    clock: fixedClock().now,
    faults: [
      { method: 'screenshot', type: 'error', detail: 'decode_failed' },
      { method: 'screenshot', type: 'timeout' },
    ],
  });

  await expectCode(device.screenshot(), ERROR.DEVICE_CAPTURE_FAILED, 'decode_failed');
  await expectCode(device.screenshot(), ERROR.DEVICE_TIMEOUT);
  const frame = await device.screenshot();
  assert.equal(frame.width, 960);
});

test('click maps 0-1 to the screenshot space and reports sent/not_sent/unknown', async () => {
  const device = new MockDevice({ clock: fixedClock().now });

  await expectCode(
    device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' }),
    ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
    'frame_size_changed',
  );
  await device.screenshot();
  await expectCode(
    device.click({ x: 1.2, y: 0.5 }, { mode: 'post_message' }),
    ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS,
  );

  const sent = await device.click({ x: 0.25, y: 0.75 }, { mode: 'post_message' });
  assert.equal(sent.outcome, 'sent');
  assert.equal(sent.dispatched, true);
  assert.deepEqual(sent.point, { x: 240, y: 540 });

  device.injectFault({ method: 'click', type: 'unknown' });
  const unknown = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });
  assert.equal(unknown.outcome, 'unknown');
  assert.equal(unknown.dispatched, true);

  device.injectFault({ method: 'click', type: 'timeout_before_send' });
  const notSent = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });
  assert.equal(notSent.outcome, 'not_sent');
  assert.equal(notSent.dispatched, false);
  assert.equal(notSent.errorCode, ERROR.DEVICE_TIMEOUT);

  device.injectFault({ method: 'click', type: 'timeout_after_send' });
  const afterSend = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });
  assert.equal(afterSend.outcome, 'unknown');
  assert.equal(afterSend.dispatched, true);
  assert.equal(afterSend.errorCode, ERROR.DEVICE_TIMEOUT);

  device.injectFault({ method: 'click', type: 'reject' });
  await expectCode(
    device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' }),
    ERROR.DEVICE_INPUT_UNAVAILABLE,
  );

  await expectCode(
    device.click({ x: 0.5, y: 0.5 }, { mode: 'foreground' }),
    ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
  );
  const foreground = await device.click(
    { x: 0.5, y: 0.5 },
    {
      mode: 'foreground',
      foregroundConsent: { grantedAt: new Date(START).toISOString(), scope: 'test' },
    },
  );
  assert.equal(foreground.outcome, 'sent');
});

test('key requires keys and refuses input once the window is lost', async () => {
  const device = new MockDevice({ clock: fixedClock().now });
  await device.screenshot();

  await expectCode(device.key([], { mode: 'post_message' }), ERROR.CONTRACT_PARAM_INVALID);

  const result = await device.key(['enter', 'ctrl+s'], { mode: 'post_message' });
  assert.equal(result.outcome, 'sent');
  assert.equal(result.dispatched, true);
  const call = device.callsLog.at(-1);
  assert.ok(call !== undefined);
  const args = call.args;
  assert.ok(typeof args === 'object' && args !== null && 'keys' in args);
  assert.deepEqual(args.keys, ['enter', 'ctrl+s']);

  device.markWindowLost();
  await expectCode(device.screenshot(), ERROR.DEVICE_WINDOW_LOST);

  const dispatchedBefore = device.dispatchedCount;
  const lost = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });
  assert.equal(lost.outcome, 'not_sent');
  assert.equal(lost.dispatched, false);
  assert.equal(lost.errorCode, ERROR.DEVICE_WINDOW_LOST);
  assert.equal(device.dispatchedCount, dispatchedBefore);
});

test('probe without a safe target reports unverified and sends no input', async () => {
  const device = new MockDevice({ clock: fixedClock().now });
  const plan = await planFor(device, undefined);

  const result = await device.probeInput(plan);
  assert.equal(result.status, 'unverified');
  assert.equal(result.inputMode, 'unverified');
  assert.equal(result.keyMode, 'unverified');
  assert.equal(result.attempts.length, 0);
  assert.equal(result.cacheKeyHash, hashProbeCacheKey(plan.cacheKey));
  assert.equal(device.callsLog.filter((call) => call.method === 'click').length, 0);
});

test('probe walks the candidate chain and verifies the first accepted mode', async () => {
  const device = new MockDevice({
    clock: fixedClock().now,
    acceptedModes: ['send_message_with_window_pos'],
  });
  const plan = await planFor(device, TARGET, ['post_message', 'send_message_with_window_pos']);

  const result = await device.probeInput(plan);
  assert.equal(result.status, 'verified');
  assert.equal(result.inputMode, 'send_message_with_window_pos');
  assert.equal(result.keyMode, 'send_message_with_window_pos');
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0]?.accepted, false);
  assert.equal(result.attempts[1]?.accepted, true);
  assert.equal(result.cacheKeyHash, hashProbeCacheKey(plan.cacheKey));
  assert.ok(result.before !== undefined);
  assert.ok(result.after !== undefined);
  assert.equal(device.callsLog.filter((call) => call.method === 'click').length, 2);
});

test('probe reports no_accepted_mode when the verifier rejects every attempt', async () => {
  const verifier = new FakeProbeVerifier({ passed: false });
  const device = new MockDevice({ clock: fixedClock().now, verifier });
  const plan = await planFor(device, TARGET, ['post_message', 'send_message_with_window_pos']);

  const result = await device.probeInput(plan);
  assert.equal(result.status, 'no_accepted_mode');
  assert.equal(result.inputMode, 'unverified');
  assert.equal(result.attempts.length, 2);
  assert.equal(verifier.calls.length, 2);
});

test('probe baseline failures map to DEVICE_PROBE_FAILED', async () => {
  const device = new MockDevice({
    clock: fixedClock().now,
    faults: [{ method: 'screenshot', type: 'error' }],
  });
  const plan = await planFor(device, TARGET, ['post_message']);

  await expectCode(device.probeInput(plan), ERROR.DEVICE_PROBE_FAILED);
});

test('cancel aborts waits and rejects every new send before dispatch', async () => {
  const device = new MockDevice({ clock: fixedClock().now });
  await device.screenshot();

  const waiting = device.wait(10_000);
  device.cancel('user_stop');
  await expectCode(waiting, ERROR.DEVICE_CANCELLED);
  assert.equal(device.isCancelled, true);
  assert.equal(device.lastCancelReason, 'user_stop');

  const dispatchedBefore = device.dispatchedCount;
  await expectCode(
    device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' }),
    ERROR.DEVICE_CANCELLED,
  );
  await expectCode(device.key(['enter'], { mode: 'post_message' }), ERROR.DEVICE_CANCELLED);
  assert.equal(device.dispatchedCount, dispatchedBefore);

  device.cancel('shutdown');
  assert.equal(device.lastCancelReason, 'shutdown');
});

test('wait resolves without dispatching input', async () => {
  const device = new MockDevice({ clock: fixedClock().now });
  await device.wait(1);
  assert.equal(device.dispatchedCount, 0);
  assert.equal(device.callsLog.at(-1)?.method, 'wait');
});

test('listWindows hides minimized windows unless asked; minimized input is refused', async () => {
  const device = new MockDevice({ clock: fixedClock().now, window: { minimized: true } });

  await expectCode(device.listWindows({ gameProfileRef: GAME_REF }), ERROR.DEVICE_WINDOW_NOT_FOUND);
  const listed = await device.listWindows({
    gameProfileRef: GAME_REF,
    includeMinimized: true,
  });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.minimized, true);

  await device.screenshot();
  const refused = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });
  assert.equal(refused.outcome, 'not_sent');
  assert.equal(refused.dispatched, false);
  assert.equal(refused.errorCode, ERROR.DEVICE_INPUT_UNAVAILABLE);
});

test('post_message still sends when focus is elsewhere; foreground refuses', async () => {
  const device = new MockDevice({ clock: fixedClock().now });
  await device.screenshot();
  device.setForeground('0x0000000000FFEEDD');

  const posted = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });
  assert.equal(posted.outcome, 'sent');
  assert.equal(posted.dispatched, true);

  const before = device.dispatchedCount;
  const foreground = await device.click(
    { x: 0.5, y: 0.5 },
    {
      mode: 'foreground',
      foregroundConsent: { grantedAt: new Date(START).toISOString(), scope: 'test' },
    },
  );
  assert.equal(foreground.outcome, 'not_sent');
  assert.equal(foreground.dispatched, false);
  assert.equal(device.dispatchedCount, before);
});

test('frame size changes block input until the next screenshot', async () => {
  const device = new MockDevice({ clock: fixedClock().now });
  await device.screenshot();

  device.setFrameSize(1280, 720);
  await expectCode(
    device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' }),
    ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
    'frame_size_changed',
  );

  const frame = await device.screenshot();
  assert.equal(frame.width, 1280);
  const click = await device.click({ x: 0.5, y: 0.5 }, { mode: 'post_message' });
  assert.deepEqual(click.point, { x: 640, y: 360 });
});
