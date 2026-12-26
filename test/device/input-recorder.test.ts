import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import type { Frame, WindowBinding } from '../../src/contracts/device.js';
import { frameSchema, windowBindingSchema } from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { GameProfileRef } from '../../src/contracts/game.js';
import type { Trace } from '../../src/contracts/trace.js';
import { traceSchema } from '../../src/contracts/trace.js';
import { compile } from '../../src/core/compiler/compile.js';
import { FileFrameStore } from '../../src/core/trace/frame-store.js';
import { FileTraceSink } from '../../src/core/trace/trace-sink.js';
import { readTraceSteps } from '../../src/core/workflow/trace-replay.js';
import type { HookEvent } from '../../src/device/windows/input-events.js';
import {
  type HookLaunchArgs,
  type HookLauncher,
  type HookSession,
  RecordingLifecycle,
  type RecordingResult,
  WindowsInputRecorder,
} from '../../src/device/windows/input-recorder.js';
import { ManualClock, tempRoot } from '../trace/fixtures.js';
import { encodePng } from '../verify/png-fixture.js';

/**
 * 人工录制端到端（无真实窗口）：假事件流 + 合成帧 → trace.json / trace.jsonl
 * → 编译器必须接受。真实窗口的验收另见 docs/RECORDING.md。
 */

const WIDTH = 64;
const HEIGHT = 48;
const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};
const START_AT = Date.UTC(2026, 11, 10, 0, 0, 0);
const ISO = (ms: number): string => new Date(ms).toISOString();

const BINDING: WindowBinding = windowBindingSchema.parse({
  bindingId: 'binding-1',
  hwndHex: '0x0000000000001234',
  pid: 4321,
  title: 'Untitled - Notepad',
  className: 'Notepad',
  processName: 'notepad.exe',
  clientArea: { width: 800, height: 600 },
  dpi: 96,
  windowMode: 'windowed',
  minimized: false,
  monitor: { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, primary: true },
  boundAt: ISO(START_AT),
});

function applyBlocks(
  blocks: readonly { x: number; y: number; width: number; height: number }[],
): Frame {
  const rgba = new Uint8Array(WIDTH * HEIGHT * 4);
  for (let index = 0; index < WIDTH * HEIGHT; index += 1) {
    rgba[index * 4] = 16;
    rgba[index * 4 + 1] = 16;
    rgba[index * 4 + 2] = 16;
    rgba[index * 4 + 3] = 255;
  }
  blocks.forEach((box, index) => {
    const color = [(index + 1) * 40, 200 - index * 20, 60] as const;
    for (let y = box.y; y < box.y + box.height; y += 1) {
      for (let x = box.x; x < box.x + box.width; x += 1) {
        const at = (y * WIDTH + x) * 4;
        rgba[at] = color[0];
        rgba[at + 1] = color[1];
        rgba[at + 2] = color[2];
      }
    }
  });
  const data = new Uint8Array(encodePng({ width: WIDTH, height: HEIGHT, rgba }));
  return frameSchema.parse({
    data,
    mime: 'image/png',
    width: WIDTH,
    height: HEIGHT,
    space: 'screenshot',
    mode: 'frame_pool',
    capturedAt: ISO(START_AT),
    captureMs: 0,
    contentHash: createHash('sha256').update(data).digest('hex'),
  });
}

async function listFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files;
}

function makeFrames(): Frame[] {
  const blocks: { x: number; y: number; width: number; height: number }[] = [];
  const frames: Frame[] = [applyBlocks(blocks)];
  const additions = [
    { x: 10, y: 10, width: 6, height: 6 },
    { x: 24, y: 14, width: 6, height: 6 },
    { x: 40, y: 20, width: 6, height: 6 },
    { x: 30, y: 32, width: 6, height: 6 },
  ];
  for (const addition of additions) {
    blocks.push(addition);
    frames.push(applyBlocks([...blocks]));
  }
  const last = frames[frames.length - 1];
  assert.ok(last !== undefined);
  frames.push(last);
  return frames;
}

function deviceFrom(frames: readonly Frame[]): {
  screenshot(): Promise<Frame>;
  calls: () => number;
} {
  let index = 0;
  return {
    calls: () => index,
    async screenshot(): Promise<Frame> {
      const frame = frames[Math.min(index, frames.length - 1)];
      index += 1;
      if (frame === undefined) throw new Error('no frames');
      return frame;
    },
  };
}

function sessionOf(
  events: readonly HookEvent[],
  exit = { code: 0, stderr: '' },
): HookSession & {
  stopped: () => boolean;
} {
  let stopped = false;
  return {
    events: (async function* () {
      for (const event of events) yield event;
    })(),
    async stop() {
      stopped = true;
    },
    exited: Promise.resolve(exit),
    stopped: () => stopped,
  };
}

const START_EVENT: HookEvent = {
  t: 'start',
  hwnd: BINDING.hwndHex,
  pid: BINDING.pid,
  client: { x: 0, y: 0, w: 800, h: 600 },
  dpi: 96,
  at: ISO(START_AT),
};

function focusEvent(): HookEvent {
  return { t: 'focus', focused: true, at: ISO(START_AT) };
}

function click(x: number, y: number, downAt: number, upAt: number, injected = false): HookEvent[] {
  const base = {
    t: 'mouse' as const,
    button: 'left' as const,
    x,
    y,
    cx: Math.round(x * 800),
    cy: Math.round(y * 600),
    sx: 0,
    sy: 0,
    injected,
    at: ISO(START_AT),
  };
  return [
    { ...base, down: true, elapsedMs: downAt },
    { ...base, down: false, elapsedMs: upAt },
  ];
}

function keyEvent(vk: number, down: boolean, elapsedMs: number): HookEvent {
  return {
    t: 'key',
    vk,
    scan: 0,
    down,
    extended: false,
    injected: false,
    at: ISO(START_AT),
    elapsedMs,
  };
}

function stopEvent(reason: 'hotkey' | 'stop_file' | 'window_lost'): HookEvent {
  return { t: 'stop', reason, dropped: 0, at: ISO(START_AT) };
}

function envFor(): NonNullable<Trace['env']> {
  return {
    schemaVersion: 1,
    gameProfileRef: GAME_REF,
    windowClass: 'Notepad',
    windowMode: 'windowed',
    clientArea: { width: 800, height: 600 },
    dpi: 96,
    screenshotSpace: { width: WIDTH, height: HEIGHT },
    captureMode: 'frame_pool',
    displayHandleResolution: 'matched',
    monitorTopologySignature: 'monitor:0,0,1920x1080;primary=yes',
    contentProtected: false,
    inputMode: 'unverified',
    maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
    piVersion: '1.8.0',
    binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
    hostIntegrity: 'medium',
    gameIntegrity: 'high',
    windowsBuild: '10.0.26100',
    recordedAt: ISO(START_AT),
  };
}

type RecorderOverrides = {
  readonly platform?: NodeJS.Platform;
};

function harness(
  root: string,
  frames: readonly Frame[],
  session: HookSession,
  overrides: RecorderOverrides = {},
): { recorder: WindowsInputRecorder; launchArgs: () => HookLaunchArgs | undefined } {
  let captured: HookLaunchArgs | undefined;
  const launcher: HookLauncher = async (args) => {
    captured = args;
    return session;
  };
  const device = deviceFrom(frames);
  const recorder = new WindowsInputRecorder({
    dataRoot: root,
    binding: BINDING,
    gameProfileRef: GAME_REF,
    goal: { text: '在记事本里输入 ab', taskGoalType: 'reference' },
    envFor: () => envFor(),
    device: { screenshot: () => device.screenshot() },
    openFrames: (dir) => new FileFrameStore(dir),
    openStepSink: (file) => FileTraceSink.open(file),
    launcher,
    clock: new ManualClock(START_AT),
    sleep: async () => undefined,
    // 录制逻辑与平台无关，默认 win32 让同一套用例在任一 CI 上跑；平台门红检显式传 linux。
    platform: overrides.platform ?? 'win32',
  });
  return { recorder, launchArgs: () => captured };
}

test('录制：真实事件流 → tap/key/wait → trace.json + trace.jsonl，编译器接受', async (t) => {
  const root = await tempRoot(t);
  const frames = makeFrames();
  const events: HookEvent[] = [
    START_EVENT,
    focusEvent(),
    ...click(0.3, 0.4, 100, 160),
    keyEvent(65, true, 300),
    keyEvent(65, false, 360),
    keyEvent(66, true, 1200),
    keyEvent(66, false, 1260),
    stopEvent('hotkey'),
  ];
  const session = sessionOf(events);
  const { recorder, launchArgs } = harness(root, frames, session);

  const result = await recorder.record();

  assert.equal(launchArgs()?.pid, BINDING.pid);
  assert.equal(launchArgs()?.hwndHex, BINDING.hwndHex);
  assert.ok(launchArgs()?.outFile.endsWith('input-events.jsonl'));

  assert.equal(result.steps, 4);
  assert.equal(result.stopReason, 'hotkey');
  assert.equal(result.stats.taps, 1);
  assert.equal(result.stats.keys, 2);
  assert.equal(result.stats.waits, 1);

  const raw = JSON.parse(await readFile(result.tracePath, 'utf8')) as Trace;
  const trace = traceSchema.parse(raw);
  assert.equal(trace.source, 'recording');
  assert.equal(trace.modelCalls.length, 0);
  assert.deepEqual(
    trace.steps.map((step) => step.action.kind),
    ['tap', 'key', 'wait', 'key'],
  );
  assert.deepEqual(trace.steps[1]?.action.keys, ['a']);
  assert.deepEqual(trace.steps[3]?.action.keys, ['b']);

  const tap = trace.steps[0]?.action;
  assert.ok(tap !== undefined && tap.target !== undefined);
  assert.equal(tap.target.strategy, 'normalized');
  assert.ok(Math.abs((tap.target.x ?? 0) - 0.3) < 0.01);
  for (const step of trace.steps) {
    assert.ok((step.action.until?.length ?? 0) > 0, `step ${step.seq} has no postcondition`);
    assert.ok(step.beforeFrame !== undefined);
    assert.ok(step.beforeFrame.relPath.startsWith('blobs/sha256/'));
    assert.ok(step.afterFrame !== undefined);
  }

  assert.equal(trace.goal?.goalAssertions.length, result.goalAssertions);
  assert.ok(result.goalAssertions > 0);
  assert.equal(trace.userMarks[0]?.mark, 'success');
  assert.equal(trace.userMarks[0]?.seq, 4);

  // 帧真的落盘且校验和一致。
  const frameDir = path.join(path.dirname(result.tracePath), 'frames');
  for (const step of trace.steps) {
    assert.ok(step.beforeFrame !== undefined);
    const bytes = await readFile(path.join(frameDir, step.beforeFrame.relPath));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), step.beforeFrame.sha256);
  }
  assert.ok((await stat(path.join(path.dirname(result.tracePath), 'final-frame.png'))).size > 0);

  // trace.jsonl 是可回放的步骤流：读回来与 trace.json 的步骤一致。
  const stepsFromJsonl = await readTraceSteps(result.stepsPath);
  assert.deepEqual(
    stepsFromJsonl.map((step) => step.action.kind),
    ['tap', 'key', 'wait', 'key'],
  );
  assert.deepEqual(
    stepsFromJsonl.map((step) => step.seq),
    [1, 2, 3, 4],
  );

  // 编译器必须接受这条录制 Trace（goal 断言带 ledgerField 'screen'）。
  const compiled = compile(trace, {
    workflowId: 'recorded',
    createdAt: ISO(START_AT),
    confirmedProgressFields: ['screen'],
  });
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;
  assert.equal(compiled.report.stepCount, 4);
  assert.deepEqual(
    compiled.candidate.proposed.steps.map((step) => step.action.kind),
    ['click', 'key', 'waitFor', 'key'],
  );
});

test('红检：没有任何动作时不写 Trace，报 TRACE_INSUFFICIENT', async (t) => {
  const root = await tempRoot(t);
  const frames = makeFrames();
  const session = sessionOf([START_EVENT, focusEvent(), stopEvent('hotkey')]);
  const recorder = harness(root, frames, session).recorder;

  await assert.rejects(
    recorder.record(),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.TRACE_INSUFFICIENT &&
      error.detail === 'incomplete',
  );
  assert.equal(session.stopped(), true);
  // 目录可能在打开 sink 时就建出来了，但任何 trace 文件都不能存在。
  const leftovers = await listFiles(path.join(root, 'recordings')).catch(() => [] as string[]);
  assert.deepEqual(
    leftovers.filter((file) => /trace\.jsonl?$/.test(file)),
    [],
  );
});

test('红检：钩子中途退出（没有 stop 行）显式失败，并带上 stderr', async (t) => {
  const root = await tempRoot(t);
  const frames = makeFrames();
  const session = sessionOf([START_EVENT], { code: 3, stderr: 'SetWindowsHookEx failed' });
  const recorder = harness(root, frames, session).recorder;

  await assert.rejects(recorder.record(), (error: unknown) => {
    return (
      error instanceof CapyAgentError &&
      error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
      /SetWindowsHookEx failed/.test(error.message)
    );
  });
  assert.equal(session.stopped(), true);
});

test('红检：钩子没报 start 就结束时不开始录制', async (t) => {
  const root = await tempRoot(t);
  const frames = makeFrames();
  const session = sessionOf([], { code: 3, stderr: '' });
  const recorder = harness(root, frames, session).recorder;

  await assert.rejects(
    recorder.record(),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.ENVIRONMENT_UNSUPPORTED,
  );
});

test('红检：目标窗口消失报 DEVICE_WINDOW_LOST', async (t) => {
  const root = await tempRoot(t);
  const frames = makeFrames();
  const session = sessionOf([
    START_EVENT,
    focusEvent(),
    ...click(0.3, 0.4, 100, 160),
    stopEvent('window_lost'),
  ]);
  const recorder = harness(root, frames, session).recorder;

  await assert.rejects(
    recorder.record(),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_LOST,
  );
});

test('红检：画面从未变化时无法导出 goal 断言，报 goal_not_verified', async (t) => {
  const root = await tempRoot(t);
  const same = applyBlocks([]);
  const session = sessionOf([
    START_EVENT,
    focusEvent(),
    ...click(0.3, 0.4, 100, 160),
    stopEvent('hotkey'),
  ]);
  const recorder = harness(root, [same], session).recorder;

  await assert.rejects(
    recorder.record(),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.TRACE_INSUFFICIENT &&
      error.detail === 'goal_not_verified',
  );
});

test('红检：非 Windows 平台明确报不支持', async () => {
  const session = sessionOf([START_EVENT, stopEvent('hotkey')]);
  const recorder = harness('C:\\tmp\\unused', makeFrames(), session, {
    platform: 'linux',
  }).recorder;
  await assert.rejects(
    recorder.record(),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
      error.detail === 'input_hook_unavailable',
  );
});

test('注入事件默认不录：只有注入事件时按「没录到」失败', async (t) => {
  const root = await tempRoot(t);
  const frames = makeFrames();
  const injected = click(0.3, 0.4, 100, 160, true);
  const session = sessionOf([START_EVENT, focusEvent(), ...injected, stopEvent('hotkey')]);
  const recorder = harness(root, frames, session).recorder;

  await assert.rejects(
    recorder.record(),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.TRACE_INSUFFICIENT &&
      /injected/.test(error.message),
  );
});

test('稳定帧端口：用 screenshotStable，超时帧计入 unsettled', async (t) => {
  const root = await tempRoot(t);
  const base = makeFrames();
  const first = base[0] as Frame;
  const second = base[1] as Frame;
  const third = base[2] as Frame;
  // 初始帧的稳定判定要连续两帧相同；动作后的帧用 screenshotStable（这里恒超时）。
  const frames: Frame[] = [first, first, first, second, second, third, third];
  let calls = 0;
  const device = {
    async screenshot() {
      const frame = frames[Math.min(calls, frames.length - 1)] as Frame;
      calls += 1;
      return frame;
    },
    async screenshotStable() {
      const frame = frames[Math.min(calls, frames.length - 1)] as Frame;
      calls += 1;
      // 动作后的帧判定超时：这类帧要计入 unsettled，不能冒充稳定帧。
      return { ...frame, stable: false, observedChange: false, polls: 2, elapsedMs: 40 };
    },
  };
  const events: HookEvent[] = [
    START_EVENT,
    focusEvent(),
    ...click(0.3, 0.4, 100, 160),
    stopEvent('hotkey'),
  ];
  const recorder = new WindowsInputRecorder({
    dataRoot: root,
    binding: BINDING,
    gameProfileRef: GAME_REF,
    goal: { text: '点一下', taskGoalType: 'reference' },
    envFor: () => envFor(),
    device,
    openFrames: (dir) => new FileFrameStore(dir),
    openStepSink: (file) => FileTraceSink.open(file),
    launcher: async () => sessionOf(events),
    clock: new ManualClock(START_AT),
    sleep: async () => undefined,
    // 稳定帧逻辑与平台无关，钉死 win32 让 Ubuntu CI 也跑这条用例。
    platform: 'win32',
  });

  const result = await recorder.record();
  assert.equal(result.steps, 1);
  // 初始帧前会先丢弃一帧（帧池首帧可能是旧画面），所以稳定帧一共三次。
  assert.equal(result.frames.settled + result.frames.unsettled, 3);
  assert.equal(result.frames.unsettled, 1);
  const trace = traceSchema.parse(JSON.parse(await readFile(result.tracePath, 'utf8')));
  const firstStep = trace.steps[0];
  assert.ok(firstStep !== undefined);
  assert.ok(firstStep.beforeFrame !== undefined);
  // 稳定帧带出来的 stable/observedChange/polls 不能漏进 Trace 的帧引用校验。
  assert.equal('stable' in firstStep.beforeFrame, false);
});

/* ------------------------------------------------------- T07 recording lifecycle */

function deferred<T>(): ReturnType<typeof Promise.withResolvers<T>> {
  return Promise.withResolvers<T>();
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('lateHookExit: onStarted 后钩子退出会拒绝并清 active，二次 stop 幂等，可重新录制', async (t) => {
  const root = await tempRoot(t);
  const frames = makeFrames();
  let stopCalls = 0;
  let capturedControl: { stop(): Promise<void> } | undefined;
  const lateExit = {
    events: (async function* () {
      yield START_EVENT;
    })(),
    async stop() {
      stopCalls += 1;
    },
    exited: Promise.resolve({ code: 3, stderr: 'hook exited after start' }),
  } satisfies HookSession;

  const first = new WindowsInputRecorder({
    dataRoot: root,
    binding: BINDING,
    gameProfileRef: GAME_REF,
    goal: { text: 'late exit', taskGoalType: 'reference' },
    envFor: () => envFor(),
    device: { screenshot: async () => frames[0] as Frame },
    openFrames: (dir) => new FileFrameStore(dir),
    openStepSink: (file) => FileTraceSink.open(file),
    launcher: async () => lateExit,
    clock: new ManualClock(START_AT),
    sleep: async () => undefined,
    onStarted: (control) => {
      capturedControl = control;
    },
    platform: 'win32',
  });

  await assert.rejects(
    first.record(),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.ENVIRONMENT_UNSUPPORTED &&
      /hook exited after start/.test(error.message),
  );
  assert.ok(capturedControl !== undefined, 'onStarted was reached before the late exit');
  assert.equal(stopCalls, 1, 'finally stopped the hook once');

  // Second stop is idempotent and must not call the hook stop again / throw.
  await capturedControl?.stop();
  await capturedControl?.stop();
  assert.equal(stopCalls, 1);

  // Once the failed recording is cleared a new recording works.
  const events: HookEvent[] = [
    START_EVENT,
    focusEvent(),
    ...click(0.3, 0.4, 100, 160),
    stopEvent('hotkey'),
  ];
  const { recorder } = harness(root, makeFrames(), sessionOf(events));
  const result = await recorder.record();
  assert.equal(result.steps, 1);
  assert.equal(result.stopReason, 'hotkey');
});

test('lateHookExit: RecordingLifecycle 在 onStarted 后失败时清 active 且可重新开始', async () => {
  const lifecycle = new RecordingLifecycle();
  const started = deferred<{ stop(): Promise<void> }>();
  const done = deferred<RecordingResult>();
  let stopCalls = 0;
  const startPromise = lifecycle.start({
    recordingId: 'rec-1',
    tracePath: 'D:/data/recordings/rec-1/trace.json',
    started: started.promise,
    done: done.promise,
  });
  assert.equal(lifecycle.status().phase, 'starting');
  assert.equal(lifecycle.canStart(), false);
  started.resolve({
    stop: async () => {
      stopCalls += 1;
    },
  });
  await startPromise;
  assert.equal(lifecycle.status().phase, 'active');

  done.reject(new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'hook died after onStarted'));
  await flushAsync();
  assert.equal(lifecycle.canStart(), true, 'failed recording clears active');
  assert.equal(lifecycle.status('rec-1').phase, 'failed');
  assert.equal(lifecycle.status('rec-1').code, ERROR.ENVIRONMENT_UNSUPPORTED);

  // Repeated stop returns the same terminal failure and never re-enters stop.
  await assert.rejects(
    () => lifecycle.stop('rec-1'),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.ENVIRONMENT_UNSUPPORTED,
  );
  await assert.rejects(
    () => lifecycle.stop('rec-1'),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.ENVIRONMENT_UNSUPPORTED,
  );
  assert.equal(stopCalls, 0);

  // A new recording can start immediately after the failure.
  const secondStarted = deferred<{ stop(): Promise<void> }>();
  const secondDone = deferred<RecordingResult>();
  const secondStart = lifecycle.start({
    recordingId: 'rec-2',
    tracePath: 'D:/data/recordings/rec-2/trace.json',
    started: secondStarted.promise,
    done: secondDone.promise,
  });
  secondStarted.resolve({ stop: async () => undefined });
  await secondStart;
  assert.equal(lifecycle.status().recordingId, 'rec-2');
  assert.equal(lifecycle.status().phase, 'active');
});

test('RecordingLifecycle: stop 并发/重复幂等，成功回执一致，停止后可重新录制', async () => {
  const lifecycle = new RecordingLifecycle();
  const started = deferred<{ stop(): Promise<void> }>();
  const done = deferred<RecordingResult>();
  let stopCalls = 0;
  const start = lifecycle.start({
    recordingId: 'rec-ok',
    tracePath: 'D:/data/recordings/rec-ok/trace.json',
    started: started.promise,
    done: done.promise,
  });
  started.resolve({
    stop: async () => {
      stopCalls += 1;
    },
  });
  await start;
  assert.equal(lifecycle.canStart(), false);

  const result = {
    traceId: 'rec-ok',
    tracePath: 'D:/data/recordings/rec-ok/trace.json',
    stepsPath: 'D:/data/recordings/rec-ok/trace.jsonl',
    frameRoot: 'D:/data/recordings/rec-ok/frames',
    steps: 3,
    events: 5,
    stopReason: 'hotkey',
    stats: { events: 5, taps: 1, keys: 2, waits: 1, ignoredInjected: 0, ignoredDrags: 0 },
    goalAssertions: 1,
    goalAssertion: undefined,
    frames: { settled: 1, unsettled: 0 },
  } as unknown as RecordingResult;
  done.resolve(result);

  const firstStop = lifecycle.stop('rec-ok');
  const secondStop = lifecycle.stop('rec-ok');
  assert.equal(firstStop, secondStop, 'in-flight stop is shared');
  const receipt = await firstStop;
  assert.deepEqual(receipt, {
    tracePath: 'D:/data/recordings/rec-ok/trace.json',
    steps: 3,
    actions: 4,
  });
  assert.equal(stopCalls, 1);
  assert.equal(lifecycle.canStart(), true);
  const repeated = await lifecycle.stop('rec-ok');
  assert.deepEqual(repeated, receipt);
  assert.equal(stopCalls, 1);
  assert.equal(lifecycle.status('rec-ok').phase, 'succeeded');
});
