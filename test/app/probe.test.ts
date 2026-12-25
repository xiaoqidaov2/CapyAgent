import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProbeCacheKey,
  DeviceRuntimeProbe,
  type ProbeEnvironment,
  probeCacheKeyHash,
} from '../../src/app/probe.js';
import type { WindowBinding } from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { GameProfileRef, ProbeTarget } from '../../src/contracts/game.js';
import type { RunRequest } from '../../src/contracts/run.js';
import { MemoryProbeCacheStore, recordFromProbe } from '../../src/core/probe/cache.js';
import { hashProbeCacheKey, MockDevice } from '../../src/device/mock/mock-device.js';
import { makeProbeOutcome, makeRequest } from '../loop/fixtures.js';

/**
 * 真实探测端口（TRD §4.2、§6.4、§6.9A）。
 *
 * 正面：无缓存时按档案目标探测一次并写缓存，命中缓存时不发探测点击；
 * 反面：无安全目标、没有可用输入方式、宿主权限不足、缺显示器几何都 fail-closed。
 */

const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'e'.repeat(64),
};

const TARGET: ProbeTarget = {
  description: 'open settings',
  point: { x: 0.4, y: 0.8 },
  expectChange: [
    {
      kind: 'ocr',
      mode: 'contains',
      text: 'Graphics',
      region: { x: 0, y: 0, width: 1, height: 0.35 },
      threshold: 0.6,
    },
  ],
  dangerousElementCheck: [],
  recover: { strategy: 'auto', timeoutMs: 5000 },
};

const ENVIRONMENT: ProbeEnvironment = {
  hostIntegrity: 'medium',
  gameIntegrity: 'medium',
  displayHandleResolution: 'matched',
  contentProtected: false,
};

const clock = { now: () => Date.UTC(2026, 0, 1, 0, 0, 0) };

async function boundDevice(
  options: { acceptedModes?: readonly ('post_message' | 'send_message_with_window_pos')[] } = {},
): Promise<{ device: MockDevice; binding: WindowBinding }> {
  const device = new MockDevice({
    clock: clock.now,
    acceptedModes: options.acceptedModes ?? ['post_message'],
  });
  const binding = await device.bind({
    gameProfileRef: GAME_REF,
    hwndHex: '0x00000000000A1B2C',
  });
  return { device, binding };
}

function probeFor(args: {
  device: MockDevice;
  binding: WindowBinding;
  cache?: MemoryProbeCacheStore;
  environment?: ProbeEnvironment;
  targets?: readonly ProbeTarget[];
}): DeviceRuntimeProbe {
  return new DeviceRuntimeProbe({
    device: args.device,
    binding: args.binding,
    gameProfileRef: GAME_REF,
    probeTargets: args.targets ?? [TARGET],
    cache: args.cache ?? new MemoryProbeCacheStore(),
    clock,
    environment: args.environment ?? ENVIRONMENT,
  });
}

function request(): RunRequest {
  return makeRequest({ mode: 'explore', gameProfileRef: GAME_REF });
}

test('the app-layer cache hash matches the device-layer hash byte for byte', () => {
  const key = buildProbeCacheKey({
    binding: {
      bindingId: 'b1',
      hwndHex: '0x1',
      pid: 10,
      title: 'Game',
      className: 'Engine',
      processName: 'game.exe',
      exeIdentity: { pathStem: 'game.exe', version: '1.0.0' },
      clientArea: { width: 1922, height: 1080 },
      dpi: 96,
      windowMode: 'windowed',
      minimized: false,
      monitor: { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, primary: true },
      boundAt: '2026-01-01T00:00:00.000Z',
    },
    gameProfileRef: GAME_REF,
    capabilities: new MockDevice().capabilities(),
    environment: ENVIRONMENT,
  });

  assert.equal(probeCacheKeyHash(key), hashProbeCacheKey(key));
});

test('a cold probe runs one accepted mode and caches the verified result', async () => {
  const { device, binding } = await boundDevice();
  const cache = new MemoryProbeCacheStore();
  const probe = probeFor({ device, binding, cache });

  const outcome = await probe.run({ request: request(), signal: new AbortController().signal });

  assert.equal(outcome.inputMode, 'post_message');
  assert.equal(outcome.captureMode, 'frame_pool');
  assert.equal(outcome.cacheHit, false);
  assert.deepEqual(outcome.clientArea, binding.clientArea);
  // 静止画面下前后帧同哈希；证据只保留真实存在的帧，不凑数。
  assert.ok(outcome.evidenceRefs.length >= 1);
  assert.match(outcome.evidenceRefs[0]?.frameSha256 ?? '', /^[0-9a-f]{64}$/);
  assert.equal(device.callsLog.filter((call) => call.method === 'probeInput').length, 1);

  const { envFingerprint } = outcome;
  assert.ok('windowsBuild' in envFingerprint);
  assert.equal(envFingerprint.windowClass, binding.className);
  assert.equal(envFingerprint.clientArea.width, binding.clientArea.width);
  assert.equal(envFingerprint.dpi, binding.dpi);
  assert.equal(envFingerprint.screenshotSpace.width, 960);
  assert.equal(envFingerprint.hostIntegrity, 'medium');
  assert.equal(envFingerprint.gameIntegrity, 'medium');
  assert.match(envFingerprint.monitorTopologySignature, /^monitor:0,0,1920x1080;primary=yes$/);

  const key = buildProbeCacheKey({
    binding,
    gameProfileRef: GAME_REF,
    capabilities: device.capabilities(),
    environment: ENVIRONMENT,
  });
  const stored = cache.peek(probeCacheKeyHash(key));
  assert.ok(stored, 'a verified probe must leave a cache record');
  assert.equal(stored.status, 'verified');
  assert.equal(stored.result.inputMode, 'post_message');
  assert.equal(stored.evidenceRefs.length, outcome.evidenceRefs.length);
});

test('a verified cache hit sends no probe click but still measures a real frame', async () => {
  const { device, binding } = await boundDevice();
  const cache = new MemoryProbeCacheStore();
  const key = buildProbeCacheKey({
    binding,
    gameProfileRef: GAME_REF,
    capabilities: device.capabilities(),
    environment: ENVIRONMENT,
  });
  await cache.write(
    recordFromProbe({
      plan: { binding, cacheKey: key, target: TARGET, allowForeground: false },
      keyHash: probeCacheKeyHash(key),
      result: {
        inputMode: 'post_message',
        keyMode: 'post_message',
        captureMode: 'frame_pool',
        anchoredTouch: 'disabled',
        decidedAt: '2026-01-01T00:00:00.000Z',
        attempts: [],
      },
      evidenceRefs: ['a'.repeat(64), 'b'.repeat(64)],
    }),
  );

  const outcome = await probeFor({ device, binding, cache }).run({
    request: request(),
    signal: new AbortController().signal,
  });

  assert.equal(outcome.cacheHit, true);
  assert.equal(outcome.inputMode, 'post_message');
  assert.equal(device.callsLog.filter((call) => call.method === 'probeInput').length, 0);
  assert.equal(device.callsLog.filter((call) => call.method === 'screenshot').length, 1);
  assert.equal(outcome.evidenceRefs.length, 1);
  assert.equal(outcome.envFingerprint.screenshotSpace.width, 960);
});

test('without exeIdentity the verified cache is not consulted (§6.9A)', async () => {
  const { device, binding } = await boundDevice();
  const { exeIdentity, ...anonymous } = binding;
  assert.notEqual(exeIdentity, undefined);

  const cache = new MemoryProbeCacheStore();
  const key = buildProbeCacheKey({
    binding: anonymous,
    gameProfileRef: GAME_REF,
    capabilities: device.capabilities(),
    environment: ENVIRONMENT,
  });
  await cache.write(
    recordFromProbe({
      plan: { binding: anonymous, cacheKey: key, target: TARGET, allowForeground: false },
      keyHash: probeCacheKeyHash(key),
      result: {
        inputMode: 'post_message',
        keyMode: 'post_message',
        captureMode: 'frame_pool',
        anchoredTouch: 'disabled',
        decidedAt: '2026-01-01T00:00:00.000Z',
        attempts: [],
      },
      evidenceRefs: [],
    }),
  );

  const outcome = await probeFor({ device, binding: anonymous, cache }).run({
    request: request(),
    signal: new AbortController().signal,
  });

  assert.equal(outcome.cacheHit, false);
  assert.equal(
    device.callsLog.filter((call) => call.method === 'probeInput').length,
    1,
    'an unanchored executable must re-probe instead of trusting a cached verdict',
  );
});

test('no accepted input mode fails closed as ENVIRONMENT_UNSUPPORTED', async () => {
  const { device, binding } = await boundDevice({ acceptedModes: [] });
  await assert.rejects(
    probeFor({ device, binding }).run({
      request: request(),
      signal: new AbortController().signal,
    }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
      error.detail === 'input_not_accepted',
  );
});

test('a lower host integrity points at elevation instead of a rejected input', async () => {
  const { device, binding } = await boundDevice({ acceptedModes: [] });
  await assert.rejects(
    probeFor({
      device,
      binding,
      environment: { ...ENVIRONMENT, hostIntegrity: 'low', gameIntegrity: 'high' },
    }).run({ request: request(), signal: new AbortController().signal }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
      error.detail === 'input_requires_elevation',
  );
});

test('a profile without a safe probe target fails closed', async () => {
  const { device, binding } = await boundDevice();
  await assert.rejects(
    probeFor({ device, binding, targets: [] }).run({
      request: request(),
      signal: new AbortController().signal,
    }),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
      /no safe probe target/.test(error.message),
  );
  assert.equal(device.callsLog.filter((call) => call.method === 'probeInput').length, 0);
});

test('a binding without monitor geometry cannot produce a fingerprint', async () => {
  const { device, binding } = await boundDevice();
  const { monitor, ...withoutMonitor } = binding;
  assert.notEqual(monitor, undefined);

  await assert.rejects(
    probeFor({ device, binding: withoutMonitor }).run({
      request: request(),
      signal: new AbortController().signal,
    }),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
      /no monitor/.test(error.message),
  );
});

test('a cached outcome and a fresh outcome describe the same shapes', async () => {
  const { device, binding } = await boundDevice();
  const fresh = await probeFor({ device, binding }).run({
    request: makeRequest({ mode: 'explore', gameProfileRef: GAME_REF }),
    signal: new AbortController().signal,
  });
  assert.deepEqual(Object.keys(fresh).sort(), Object.keys(makeProbeOutcome()).sort());
});
