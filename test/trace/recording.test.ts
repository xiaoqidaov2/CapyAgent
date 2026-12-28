import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { EnvFingerprint, Frame } from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { GameProfileRef } from '../../src/contracts/game.js';
import type { Trace, TraceStep } from '../../src/contracts/trace.js';
import { traceSchema } from '../../src/contracts/trace.js';
import type { Assertion } from '../../src/contracts/workflow.js';
import { FileFrameStore } from '../../src/core/trace/frame-store.js';
import {
  FileTraceSink,
  readTrace,
  replayTo,
  traceFilePath,
} from '../../src/core/trace/trace-sink.js';
import { createAssertionEvaluator } from '../../src/core/verify/assertions.js';
import { MockDevice } from '../../src/device/mock/mock-device.js';
import { ManualClock, tempRoot } from './fixtures.js';

/**
 * LY-03：人工录制 → Trace 落盘 → 离线读回 → 按 seq 重放（TRD §8.4）。
 *
 * 全部用 `MockDevice` + 假时钟；不碰真实窗口、真实输入或模型。
 */

const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

const HWND = '0x00000000000A1B2C';
const START = Date.UTC(2026, 11, 9, 9, 0, 0);

const PIXEL: Assertion = {
  kind: 'pixel',
  mode: 'point',
  color: '#181818',
  region: { x: 0, y: 0, width: 1, height: 1 },
  point: { x: 0.5, y: 0.5 },
};

async function listFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files.sort();
}

test('录制 → 内容寻址落盘 → 离线读回 → 按 seq 重放', async (t) => {
  const root = await tempRoot(t);
  const clock = new ManualClock(START);
  const device = new MockDevice({ clock: () => clock.now() });
  await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  const capabilities = device.capabilities();

  const frameStore = new FileFrameStore(path.join(root, 'artifacts'));
  const evaluator = createAssertionEvaluator({
    recognizer: {
      async recognize() {
        throw new Error('recording test only uses pixel assertions');
      },
    },
    clock,
  });

  const points = [
    { x: 0.4, y: 0.5 },
    { x: 0.6, y: 0.5 },
  ];
  const steps: TraceStep[] = [];
  const frameHashes = new Set<string>();
  let firstFrame: Frame | undefined;

  for (const [index, point] of points.entries()) {
    const started = clock.now();
    const before = await device.screenshot();
    firstFrame ??= before;
    const beforeRef = await frameStore.put(before);
    frameHashes.add(beforeRef.sha256);

    const dispatch = await device.click(point, { mode: 'post_message' });
    assert.equal(dispatch.outcome, 'sent');

    clock.advance(400);
    device.setFrameSize(960 - (index + 1) * 20, 720 - (index + 1) * 20);
    const after = await device.screenshot();
    const afterRef = await frameStore.put(after);
    frameHashes.add(afterRef.sha256);

    const evaluation = await evaluator.evaluate({
      assertions: [PIXEL],
      frame: after,
      timeoutMs: 2000,
      signal: new AbortController().signal,
    });
    assert.equal(evaluation.passed, true);

    steps.push({
      seq: index + 1,
      startedAt: new Date(started).toISOString(),
      durationMs: clock.now() - started,
      beforeFrame: beforeRef,
      afterFrame: afterRef,
      action: {
        kind: 'tap',
        target: { strategy: 'normalized', x: point.x, y: point.y },
        until: [PIXEL],
        sideEffect: 'reversible',
      },
      assertionResults: evaluation.results,
      status: 'success',
    });
  }

  assert.ok(firstFrame !== undefined);
  assert.ok(firstFrame.mode !== 'x11_xgetimage');
  const env: EnvFingerprint = {
    schemaVersion: 1,
    gameProfileRef: GAME_REF,
    exeIdentity: { pathStem: 'mock-game.exe' },
    windowClass: 'MockGameWindow',
    windowMode: 'windowed',
    clientArea: { width: 400, height: 300 },
    dpi: 96,
    screenshotSpace: { width: firstFrame.width, height: firstFrame.height },
    captureMode: firstFrame.mode,
    displayHandleResolution: 'matched',
    monitorTopologySignature: 'mock-1920x1080',
    contentProtected: false,
    inputMode: 'post_message',
    maaFrameworkVersion: capabilities.maaFrameworkVersion,
    piVersion: capabilities.piVersion,
    binding: capabilities.binding,
    hostIntegrity: 'medium',
    gameIntegrity: 'high',
    windowsBuild: capabilities.windowsBuild,
    recordedAt: new Date(START).toISOString(),
  };

  const trace: Trace = {
    schemaVersion: 1,
    traceId: 'recording-ui-test',
    source: 'recording',
    gameProfileRef: GAME_REF,
    goal: {
      text: '记录两次点击',
      taskGoalType: 'reference',
      goalAssertions: [PIXEL],
    },
    env,
    startedAt: new Date(START).toISOString(),
    endedAt: new Date(clock.now()).toISOString(),
    result: 'success',
    steps,
    modelCalls: [],
    userMarks: [],
    retention: { pinned: true, referencePins: ['GOLDEN-REF'] },
  };

  const parsed = traceSchema.parse(trace);
  assert.equal(parsed.modelCalls.length, 0);

  for (const step of parsed.steps) {
    assert.ok(step.beforeFrame !== undefined);
    assert.equal(
      step.beforeFrame.relPath,
      `blobs/sha256/${step.beforeFrame.sha256.slice(0, 2)}/${step.beforeFrame.sha256}.png`,
    );
    if (step.afterFrame === undefined) assert.fail(`step ${step.seq} has no afterFrame`);
    assert.equal(
      step.afterFrame.relPath,
      `blobs/sha256/${step.afterFrame.sha256.slice(0, 2)}/${step.afterFrame.sha256}.png`,
    );
  }

  const files = await listFiles(path.join(root, 'artifacts'));
  assert.equal(files.length, frameHashes.size, '同一内容的帧应该只落盘一次');
  for (const step of parsed.steps) {
    const refs = [step.beforeFrame, step.afterFrame];
    for (const ref of refs) {
      if (ref === undefined) continue;
      const bytes = await readFile(path.join(root, 'artifacts', ref.relPath));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), ref.sha256);
    }
  }

  const tracePath = path.join(root, 'trace.json');
  await writeFile(tracePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  const readBack = traceSchema.parse(JSON.parse(await readFile(tracePath, 'utf8')));
  assert.deepEqual(readBack, parsed);

  const sinkPath = traceFilePath(root, parsed.traceId);
  const sink = await FileTraceSink.open(sinkPath);
  for (const step of parsed.steps) await sink.appendStep(step);
  assert.deepEqual(await readTrace(sinkPath), parsed.steps);

  const bytesBeforeReplay = await readFile(sinkPath);
  const firstOnly = await replayTo(sinkPath, 1);
  assert.deepEqual(firstOnly, [parsed.steps[0]]);
  assert.deepEqual(await readFile(sinkPath), bytesBeforeReplay);

  await assert.rejects(
    replayTo(sinkPath, 3),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});

test('录制 Trace 不能带模型调用，seq 必须连续', () => {
  const base: Trace = traceSchema.parse({
    schemaVersion: 1,
    traceId: 'recording-negative',
    source: 'recording',
    gameProfileRef: GAME_REF,
    goal: { text: '目标', taskGoalType: 'reference', goalAssertions: [PIXEL] },
    env: {
      schemaVersion: 1,
      gameProfileRef: GAME_REF,
      windowClass: 'MockGameWindow',
      windowMode: 'windowed',
      clientArea: { width: 400, height: 300 },
      dpi: 96,
      screenshotSpace: { width: 960, height: 720 },
      captureMode: 'frame_pool',
      displayHandleResolution: 'matched',
      monitorTopologySignature: 'mock-1920x1080',
      contentProtected: false,
      inputMode: 'post_message',
      maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
      piVersion: '5.14.2',
      binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
      hostIntegrity: 'medium',
      gameIntegrity: 'high',
      windowsBuild: '10.0.26100',
      recordedAt: '2026-12-09T09:00:00.000Z',
    },
    startedAt: '2026-12-09T09:00:00.000Z',
    result: 'success',
    steps: [1, 2].map((seq) => ({
      seq,
      startedAt: '2026-12-09T09:00:00.000Z',
      durationMs: 100,
      beforeFrame: {
        sha256: 'b'.repeat(64),
        relPath: `blobs/sha256/bb/${'b'.repeat(64)}.png`,
        width: 960,
        height: 720,
        space: 'screenshot',
        kind: 'full',
        capturedAt: '2026-12-09T09:00:00.000Z',
      },
      action: {
        kind: 'tap',
        target: { strategy: 'normalized', x: 0.5, y: 0.5 },
        sideEffect: 'reversible',
      },
      assertionResults: [],
      status: 'success',
    })),
    modelCalls: [],
    userMarks: [],
    retention: { pinned: false, referencePins: [] },
  });

  const withModelCall = {
    ...base,
    modelCalls: [
      {
        callId: 'call-1',
        purpose: 'act',
        usage: { inputTokens: 1, outputTokens: 1 },
        at: '2026-12-09T09:00:01.000Z',
      },
    ],
  };
  assert.equal(traceSchema.safeParse(withModelCall).success, false);

  const second = base.steps[1];
  assert.ok(second !== undefined);
  const gap = { ...base, steps: [base.steps[0], { ...second, seq: 3 }] };
  const gapResult = traceSchema.safeParse(gap);
  assert.equal(gapResult.success, false);
  if (!gapResult.success) {
    assert.match(gapResult.error.issues.map((issue) => issue.message).join(' '), /seq must be 2/);
  }
});

test('帧内容校验和不匹配时拒绝落盘', async (t) => {
  const root = await tempRoot(t);
  const clock = new ManualClock(START);
  const device = new MockDevice({ clock: () => clock.now() });
  await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  const store = new FileFrameStore(path.join(root, 'artifacts'));

  const frame = await device.screenshot();
  await assert.rejects(
    store.put({ ...frame, contentHash: 'f'.repeat(64) }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.STORE_CHECKSUM_MISMATCH,
  );
});
