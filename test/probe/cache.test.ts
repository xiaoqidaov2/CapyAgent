import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProbeCacheKey, ProbeCacheRecord } from '../../src/contracts/device.js';
import type { GameProfileRef, ProbeTarget } from '../../src/contracts/game.js';
import {
  cacheHitResult,
  isCacheUsable,
  MemoryProbeCacheStore,
  recordFromProbe,
} from '../../src/core/probe/cache.js';
import {
  FakeProbeVerifier,
  hashProbeCacheKey,
  MockDevice,
} from '../../src/device/mock/mock-device.js';

/**
 * 探测缓存（Issue #12，TRD §6.4「探测缓存」、PRD §5.1）。
 *
 * 覆盖 F-11（环境指纹 7 个字段任一变化即失效）与 F-12（连续 2 次复跑首个输入
 * 「接口成功但后置断言不成立」→ 标 suspect，下次运行前重探，不在任务中途插
 * 探测点击）。
 */

const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

const HWND = '0x00000000000A1B2C';
const START = Date.UTC(2026, 11, 8, 7, 30, 0);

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

function record(overrides: Partial<ProbeCacheRecord> = {}): ProbeCacheRecord {
  return {
    schemaVersion: 1,
    keyHash: hashProbeCacheKey(makeCacheKey()),
    key: makeCacheKey(),
    result: {
      inputMode: 'post_message',
      keyMode: 'post_message',
      captureMode: 'frame_pool',
      anchoredTouch: 'unavailable',
      decidedAt: new Date(START).toISOString(),
    },
    probeLog: [],
    evidenceRefs: [],
    status: 'verified',
    ...overrides,
  };
}

/* ------------------------------------------------ F-11: 键变化即缓存失效 */

test('F-11: every fingerprint field change produces a different cache key', () => {
  // TRD §6.4 失效条件 1–8 中进入 ProbeCacheKey 的字段，逐项改一个值。
  const variants: Array<[string, Partial<ProbeCacheKey>]> = [
    ['game profile version', { gameProfileRef: { ...GAME_REF, version: '1.0.1' } }],
    ['executable identity', { exeIdentity: { pathStem: 'other.exe' } }],
    ['window class', { windowClass: 'OtherWindow' }],
    ['window mode', { windowMode: 'borderless' }],
    ['client area', { clientArea: { width: 401, height: 300 } }],
    ['dpi', { dpi: 120 }],
    ['monitor topology', { monitorTopologySignature: 'dual-1920x1080' }],
    ['maa framework', { maaFramework: { major: 5, minor: 15, patch: 0 } }],
    ['pi version', { piVersion: '5.15.0' }],
    ['binding version', { binding: { package: '@maaxyz/maa-node', version: '5.15.0' } }],
    ['host integrity', { hostIntegrity: 'high' }],
    ['game integrity', { gameIntegrity: 'low' }],
  ];

  const baseline = hashProbeCacheKey(makeCacheKey());
  const seen = new Set([baseline]);
  for (const [label, patch] of variants) {
    const hash = hashProbeCacheKey(makeCacheKey(patch));
    assert.notEqual(hash, baseline, `${label} must change the key hash`);
    assert.ok(!seen.has(hash), `${label} must not collide with another variant`);
    seen.add(hash);
  }
  assert.equal(seen.size, variants.length + 1);
});

test('F-11: a stale key never reads another fingerprint record', async () => {
  const store = new MemoryProbeCacheStore();
  const fresh = record();
  await store.write(fresh);

  const staleHash = hashProbeCacheKey(makeCacheKey({ dpi: 120 }));
  assert.equal(await store.read(staleHash), null, 'a changed fingerprint must miss the cache');
  assert.notEqual(await store.read(fresh.keyHash), null, 'the unchanged fingerprint still hits');
});

test('F-11: a verified record short-circuits probing with zero input', () => {
  const hit = cacheHitResult({
    record: record(),
    cacheKeyHash: hashProbeCacheKey(makeCacheKey()),
    decidedAt: new Date(START).toISOString(),
  });
  assert.equal(hit.cacheHit, true);
  assert.equal(hit.status, 'verified');
  assert.equal(hit.inputMode, 'post_message');
  assert.equal(hit.captureMode, 'frame_pool');
});

/* ------------------------------------- F-12: 连续两次复跑失败标 suspect */

test('F-12: a suspect record is never reused as a hit', () => {
  assert.equal(isCacheUsable(record()), true);
  assert.equal(isCacheUsable(record({ status: 'suspect' })), false);
  assert.equal(isCacheUsable(null), false);
});

test('F-12: marking suspect keeps the record but forces a re-probe next run', async () => {
  const store = new MemoryProbeCacheStore();
  const fresh = record();
  await store.write(fresh);
  const keyHash = fresh.keyHash;

  const marked = await store.markSuspect({
    keyHash,
    runId: 'run-01',
    markedAt: new Date(START + 1000).toISOString(),
  });
  assert.equal(marked, true);

  const after = await store.read(keyHash);
  assert.notEqual(after, null);
  assert.equal(after?.status, 'suspect');
  assert.equal(after?.suspicion?.reason, 'repeated_replay_failure');
  assert.deepEqual(after?.suspicion?.runIds, ['run-01']);
  assert.equal(isCacheUsable(after), false, 'a suspect record must not be a cache hit');
});

test('F-12: a second failing run accumulates both run ids on the same record', async () => {
  const store = new MemoryProbeCacheStore();
  await store.write(record());

  await store.markSuspect({
    keyHash: record().keyHash,
    runId: 'run-01',
    markedAt: new Date(START).toISOString(),
  });
  await store.markSuspect({
    keyHash: record().keyHash,
    runId: 'run-02',
    markedAt: new Date(START + 60_000).toISOString(),
  });

  const after = await store.read(record().keyHash);
  assert.deepEqual(after?.suspicion?.runIds, ['run-01', 'run-02']);
});

test('F-12: marking an absent key reports false instead of inventing a record', async () => {
  const store = new MemoryProbeCacheStore();
  const marked = await store.markSuspect({
    keyHash: 'f'.repeat(64),
    runId: 'run-01',
    markedAt: new Date(START).toISOString(),
  });
  assert.equal(marked, false);
  assert.equal(await store.read('f'.repeat(64)), null);
});

/* ------------------------------------------------- 缓存与真实探测的衔接 */

test('a successful probe produces a verified record with its log and evidence', async () => {
  const device = new MockDevice({
    clock: () => START,
    acceptedModes: ['post_message'],
    verifier: new FakeProbeVerifier({ passed: true }),
  });
  const binding = await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  const plan = { binding, cacheKey: makeCacheKey(), allowForeground: false, target: TARGET };
  const result = await device.probeInput(plan);

  assert.equal(result.cacheHit, false);
  assert.equal(result.status, 'verified');

  assert.equal(result.captureMode, 'frame_pool');
  const cached = recordFromProbe({
    plan,
    keyHash: result.cacheKeyHash,
    result: {
      inputMode: result.inputMode,
      keyMode: result.keyMode,
      captureMode: result.captureMode,
      anchoredTouch: result.anchoredTouch,
      decidedAt: result.decidedAt,
      attempts: result.attempts,
    },
    evidenceRefs: result.after === undefined ? [] : [result.after.frame.sha256],
  });

  assert.equal(cached.status, 'verified');
  assert.equal(cached.keyHash, result.cacheKeyHash);
  assert.equal(cached.result.inputMode, 'post_message');
  assert.equal(cached.probeLog.length, result.attempts.length);

  const store = new MemoryProbeCacheStore();
  await store.write(cached);
  assert.equal(isCacheUsable(await store.read(result.cacheKeyHash)), true);
});
