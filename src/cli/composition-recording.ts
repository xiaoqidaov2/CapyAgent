import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { RelPoint } from '../contracts/common.js';
import type { Frame, LinuxEnvFingerprint } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { COLOR_TOLERANCE } from '../contracts/recognition.js';
import {
  type RecordedAction,
  type Trace,
  type TraceStep,
  traceSchema,
} from '../contracts/trace.js';
import type { Assertion } from '../contracts/workflow.js';
import { FileFrameStore } from '../core/trace/frame-store.js';
import { writeFileAtomic } from '../core/trace/fs-utils.js';
import { FileTraceSink, traceFilePath } from '../core/trace/trace-sink.js';
import { createAssertionEvaluator } from '../core/verify/assertions.js';
import type { LinuxPixels, LinuxRecognizer } from '../device/linux/vision.js';
import type { LinuxX11Device } from '../device/linux/x11.js';

const ROOT_REGION = { x: 0, y: 0, width: 1, height: 1 };
const BUTTON = { 1: 'left', 2: 'middle', 3: 'right' } as const;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FRAMES = 150;
const MOVE_SLOP_PX = 3;
// The XI2 timestamp anchor can differ from wall-clock capture time by up to 15 ms.
const EVIDENCE_MARGIN_MS = 16;
const MAX_GESTURES = 28;
const SIDE_EFFECT = 'dangerous';

type PointerEvent =
  | { type: 'reset'; at: number }
  | ({ type: 'motion'; at: number } & RelPoint)
  | ({ type: 'press' | 'release'; at: number; button: number } & RelPoint);

type Gesture = { from: number; to: number; action: RecordedAction };
type Size = Pick<Frame, 'width' | 'height'>;

function aggregate(
  events: readonly PointerEvent[],
  size: Size,
): { gestures: Gesture[]; unsupported: boolean } {
  const gestures: Gesture[] = [];
  const incomplete = () => ({ gestures, unsupported: true });
  const nearby = (a: RelPoint, b: RelPoint) =>
    Math.hypot((a.x - b.x) * size.width, (a.y - b.y) * size.height) <= MOVE_SLOP_PX;
  let down: (RelPoint & { at: number; button: number }) | undefined;
  let lastAt = 0;
  const motion: RelPoint[] = [];
  let previous: Gesture | undefined;
  for (const event of events) {
    if (event.at < lastAt || event.type === 'reset') return incomplete();
    lastAt = event.at;
    if (event.type === 'motion') {
      if (down !== undefined) motion.push(event);
      else if (previous !== undefined && !closeTargets(previous.action.target, event, nearby))
        previous = undefined;
      continue;
    }
    if (event.type === 'press') {
      if (down !== undefined) return incomplete();
      down = event;
      motion.length = 0;
      continue;
    }
    if (down === undefined || down.button !== event.button) return incomplete();
    const start = down;
    down = undefined;
    const target = { strategy: 'normalized' as const, x: start.x, y: start.y };
    const button = BUTTON[event.button as keyof typeof BUTTON];
    const duration = event.at - start.at;
    const stationary = nearby(start, event) && motion.every((point) => nearby(start, point));
    const old = previous?.action;
    let action: RecordedAction;
    if (event.button >= 4 && event.button <= 7 && stationary && duration <= 250) {
      const axis = event.button <= 5 ? 'vertical' : 'horizontal';
      const steps = event.button % 2 === 0 ? -1 : 1;
      if (
        previous !== undefined &&
        old?.kind === 'wheel' &&
        old.axis === axis &&
        old.steps !== undefined &&
        Math.sign(old.steps) === steps &&
        start.at - previous.to <= 140 &&
        closeTargets(old.target, start, nearby)
      ) {
        if (Math.abs(old.steps) >= 12) return incomplete();
        old.steps += steps;
        previous.to = event.at;
        continue;
      }
      action = { kind: 'wheel', target, axis, steps, sideEffect: SIDE_EFFECT };
    } else if (button !== undefined && stationary && duration <= 250) {
      if (
        previous !== undefined &&
        old?.kind === 'tap' &&
        old.button === button &&
        start.at - previous.to <= 300 &&
        closeTargets(old.target, start, nearby)
      ) {
        if (old.count !== 1) return incomplete();
        old.count = 2;
        previous.to = event.at;
        continue;
      }
      action = { kind: 'tap', target, button, count: 1, sideEffect: SIDE_EFFECT };
    } else if (
      button !== undefined &&
      !nearby(start, event) &&
      duration >= 20 &&
      duration <= 5000 &&
      motion.length > 0
    ) {
      const dx = (event.x - start.x) * size.width,
        dy = (event.y - start.y) * size.height;
      const distance = Math.hypot(dx, dy);
      let progress = 0;
      const linear = motion.every((p) => {
        const x = (p.x - start.x) * size.width,
          y = (p.y - start.y) * size.height;
        const projected = (x * dx + y * dy) / distance;
        if (
          Math.abs(x * dy - y * dx) / distance > MOVE_SLOP_PX ||
          projected < -MOVE_SLOP_PX ||
          projected + MOVE_SLOP_PX < progress ||
          projected > distance + MOVE_SLOP_PX
        )
          return false;
        progress = Math.max(progress, projected);
        return true;
      });
      if (!linear || progress <= 0) return incomplete();
      action = {
        kind: 'drag',
        target,
        to: { strategy: 'normalized', x: event.x, y: event.y },
        button,
        durationMs: duration,
        sideEffect: SIDE_EFFECT,
      };
    } else return incomplete();
    if (gestures.length >= MAX_GESTURES) return incomplete();
    previous = { from: start.at, to: event.at, action };
    gestures.push(previous);
  }
  return { gestures, unsupported: down !== undefined };
}

function closeTargets(
  target: RecordedAction['target'],
  point: RelPoint,
  nearby: (a: RelPoint, b: RelPoint) => boolean,
): boolean {
  return (
    target?.x !== undefined && target.y !== undefined && nearby({ x: target.x, y: target.y }, point)
  );
}

/** Preserve only the representable prefix of target-scoped pointer events. */
export function gestureActions(events: readonly PointerEvent[], size: Size): Gesture[] {
  return aggregate(events, size).gestures;
}

function pointerEvent(line: string): PointerEvent | undefined {
  const [kind, stamp, xs, ys, detail] = line.split(' ');
  const at = Number(stamp),
    x = Number(xs),
    y = Number(ys),
    button = Number(detail);
  if (!Number.isSafeInteger(at) || at < 0) return undefined;
  if (kind === 'reset') return { type: kind, at };
  if (
    ![x, y].every((coordinate) => Number.isFinite(coordinate) && coordinate >= 0 && coordinate < 1)
  )
    return undefined;
  if (kind === 'motion') return { type: kind, at, x, y };
  if ((kind !== 'press' && kind !== 'release') || !Number.isSafeInteger(button)) return undefined;
  return { type: kind, at, x, y, button };
}

type TimedFrame = { frame: Frame; started: number; completed: number };

export function recordingPixelAssertions(frame: LinuxPixels, before?: LinuxPixels): Assertion[] {
  const { width, height, rgba } = frame;
  if (before !== undefined && (before.width !== width || before.height !== height)) return [];
  const changed: number[] = [];
  if (before !== undefined) {
    const previous = before.rgba;
    const ss = Math.max(1, Math.floor(Math.sqrt((width * height) / 360_000)));
    for (let y = 0; y < height && changed.length < 3; y += ss) {
      for (let x = 0; x < width && changed.length < 3; x += ss) {
        const i = (y * width + x) * 4;
        if (
          Math.abs((rgba[i] as number) - (previous[i] as number)) > COLOR_TOLERANCE * 2 ||
          Math.abs((rgba[i + 1] as number) - (previous[i + 1] as number)) > COLOR_TOLERANCE * 2 ||
          Math.abs((rgba[i + 2] as number) - (previous[i + 2] as number)) > COLOR_TOLERANCE * 2
        ) {
          changed.push(y * width + x);
          x += Math.max(ss, Math.floor(width / 12));
        }
      }
    }
    if (changed.length === 0) return [];
  }
  const indexes = new Set(changed);
  const changedCount = indexes.size;
  indexes.add(Math.floor(0.16 * height) * width + Math.floor(0.14 * width));
  indexes.add(Math.floor(0.48 * height) * width + Math.floor(0.43 * width));
  indexes.add(Math.floor(0.77 * height) * width + Math.floor(0.81 * width));
  return [...indexes].map((point, index) => ({
    kind: 'pixel',
    ...(index < changedCount ? { ledgerField: 'screen' } : {}),
    mode: 'point',
    region: ROOT_REGION,
    color: `#${rgba.toString('hex', point * 4, point * 4 + 3)}`,
    point: { x: ((point % width) + 0.5) / width, y: (Math.floor(point / width) + 0.5) / height },
  }));
}

/** Capture with a live lease and an explicit finish time; a lost surface never produces a runnable trace. */
export async function recordLinuxWindow(options: {
  dataRoot: string;
  traceId: string;
  leaseId: string;
  device: LinuxX11Device;
  recognizer: LinuxRecognizer;
  executable: string;
  label: string;
  durationMs: number;
  signal: AbortSignal;
  leaseAlive: () => boolean;
  onReady: () => void;
}): Promise<Trace> {
  const { device, recognizer, signal } = options;
  const capture = async (): Promise<TimedFrame> => {
    signal.throwIfAborted();
    if (!options.leaseAlive())
      throw new CapyAgentError(ERROR.DEVICE_FOREGROUND_NOT_ALLOWED, '录制租约已过期');
    const started = Date.now();
    const frame = await device.screenshot({ signal, foreground: true });
    return { frame, started, completed: Date.now() };
  };
  const frames = [await capture()];
  const initial = frames[0] as TimedFrame;
  const env: LinuxEnvFingerprint = await device.fingerprint(initial.frame, signal);
  const events: PointerEvent[] = [];
  const { promise: ready, resolve: markReady } = Promise.withResolvers<void>();
  let damaged = false,
    finished = false,
    bytes = initial.frame.data.byteLength;
  const deadline = Date.now() + options.durationMs;
  const recorder = device.startRecording({
    deadline,
    signal,
    onLine: (line) => {
      if (line === 'ready') {
        markReady();
        options.onReady();
        return;
      }
      const event = pointerEvent(line);
      if (event === undefined || events.length >= 8192) damaged = true;
      else events.push(event);
    },
  });
  const recording = recorder.done.then(
    () => {
      finished = true;
    },
    () => {
      finished = true;
      damaged = true;
    },
  );
  try {
    await Promise.race([ready, recording]);
    while (!finished && Date.now() < deadline) {
      const frame = await capture();
      if (frame.frame.contentHash === frames.at(-1)?.frame.contentHash) {
        // Deduplicate image bytes without changing this actual observation's timing.
        frame.frame.data = (frames.at(-1) as TimedFrame).frame.data;
      } else bytes += frame.frame.data.byteLength;
      frames.push(frame);
      if (bytes > MAX_BYTES || frames.length >= MAX_FRAMES) {
        damaged = true;
        break;
      }
      await delay(95, undefined, { signal });
    }
  } catch {
    damaged = true;
  } finally {
    recorder.stop();
    await recording;
  }
  damaged ||= signal.aborted || Date.now() < deadline || !options.leaseAlive();
  const { gestures, unsupported } = aggregate(events, initial.frame);
  const paths = traceFilePath(options.dataRoot, options.traceId);
  const frameStore = new FileFrameStore(
    join(options.dataRoot, 'frames', options.traceId, options.leaseId),
  );
  const traceStore = await FileTraceSink.open(paths);
  const trace: Trace = {
    schemaVersion: 2,
    source: 'recording',
    traceId: options.traceId,
    targetExecutable: options.executable,
    gameProfileRef: env.gameProfileRef,
    env,
    startedAt: initial.frame.capturedAt,
    result: 'incomplete',
    steps: [],
    modelCalls: [],
    userMarks: [],
    retention: { pinned: false, referencePins: [] },
  };
  if (!signal.aborted) {
    const evaluator = createAssertionEvaluator({ recognizer, clock: { now: Date.now } });
    let beforePixels: LinuxPixels | undefined;
    let expected: string | undefined;
    let final: Assertion[] | undefined;
    for (const [index, gesture] of gestures.entries()) {
      const next = gestures[index + 1]?.from ?? deadline;
      const beforeIndex = frames.findLastIndex(
        (value) => value.completed < gesture.from - EVIDENCE_MARGIN_MS,
      );
      const afterIndex = frames.findLastIndex(
        (value) => value.completed < next - EVIDENCE_MARGIN_MS,
      );
      const before = frames[beforeIndex],
        beforeAgain = frames[beforeIndex - 1];
      const after = frames[afterIndex],
        afterAgain = frames[afterIndex - 1];
      if (
        before === undefined ||
        beforeAgain === undefined ||
        before.frame.contentHash !== beforeAgain.frame.contentHash ||
        (expected !== undefined && before.frame.contentHash !== expected) ||
        after === undefined ||
        afterAgain === undefined ||
        afterAgain.started <= gesture.to + EVIDENCE_MARGIN_MS ||
        after.frame.contentHash !== afterAgain.frame.contentHash
      )
        break;
      if (beforePixels === undefined) {
        beforePixels = await recognizer.decode(before.frame.data, signal);
        trace.entryAssertions = recordingPixelAssertions(beforePixels);
      }
      const afterPixels = await recognizer.decode(after.frame.data, signal);
      const assertions = recordingPixelAssertions(afterPixels, beforePixels);
      if (assertions.length === 0) break;
      const verified = await evaluator.evaluate({
        assertions,
        frame: afterAgain.frame,
        timeoutMs: 1000,
        signal,
      });
      if (!verified.passed) break;
      const step: TraceStep = {
        seq: trace.steps.length + 1,
        startedAt: new Date(gesture.from).toISOString(),
        durationMs: gesture.to - gesture.from,
        beforeFrame: await frameStore.put(before.frame),
        afterFrame: await frameStore.put(afterAgain.frame),
        action: { ...gesture.action, until: assertions },
        assertionResults: verified.results,
        status: 'success',
      };
      await traceStore.appendStep(step);
      trace.steps.push(step);
      beforePixels = afterPixels;
      expected = after.frame.contentHash;
      final = assertions;
    }
    if (
      !damaged &&
      !unsupported &&
      !signal.aborted &&
      options.leaseAlive() &&
      trace.steps.length === gestures.length &&
      final !== undefined &&
      trace.entryAssertions !== undefined
    ) {
      trace.goal = {
        text: `再次达到在 ${options.label} 中验证的画面状态`,
        taskGoalType: 'desktop-recording',
        goalAssertions: final,
      };
      trace.result = 'success';
    }
  }
  trace.endedAt = new Date().toISOString();
  await writeFileAtomic(
    join(paths, '..', 'trace.json'),
    `${JSON.stringify(traceSchema.parse(trace), null, 2)}\n`,
  );
  return trace;
}
