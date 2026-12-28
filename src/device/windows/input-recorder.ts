import { type ChildProcess, spawn } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import type { FrameRef, Region } from '../../contracts/common.js';
import type {
  CaptureMode,
  EnvFingerprint,
  Frame,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
} from '../../contracts/device.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { GameProfileRef } from '../../contracts/game.js';
import type { RecordedAction, RecordedTarget, Trace, TraceStep } from '../../contracts/trace.js';
import { traceSchema } from '../../contracts/trace.js';
import type { Assertion } from '../../contracts/workflow.js';
import { decodeFrameOrThrow, pixelAssertions, samplePixelPoints } from './frame-sampling.js';
import {
  type HookEvent,
  type HookStopReason,
  InputEventMapper,
  type MappedInput,
  type MapperStats,
  parseHookLine,
} from './input-events.js';
import type { DecodedPng } from './windows-device.js';

/**
 * 人工录制（LY-03、PRD §3.1）：被动捕获真人输入 → Trace。
 *
 * 录制期间本模块只做四件事：
 *   1. 启动 `resources/input-hook/hook.ps1`（只读低级钩子，只有目标窗口在前台才记事件）；
 *   2. 消费事件流，把 down/up 合并成动作（`InputEventMapper`）；
 *   3. 每个动作前后用设备层截图，帧进内容寻址存储，动作写成 `TraceStep`；
 *   4. 停止时把动作写成 `trace.jsonl`（可回放）与 `trace.json`（可编译）。
 *
 * 两条边界：
 *   * 不注入输入、不读目标进程内存；录到的坐标一律来自钩子报告的前台窗口事件。
 *   * 「没录到」不是成功：没有动作、钩子中途退出、窗口丢失、画面从未变化，都显式报错。
 *
 * 设备层不依赖 `core/*`（TRD §2.5），帧存储与 Trace 写入通过注入的结构化端口接入。
 */

/* -------------------------------------------------------------------- ports */

/** `FileFrameStore` 满足它；设备层只要求 put。 */
export type FrameSink = {
  put(frame: Frame): Promise<FrameRef>;
};

/** `FileTraceSink` 满足它；seq 由实现分配，调用方不自己编号。 */
export type StepSink = {
  appendStep(step: TraceStep): Promise<number>;
};

export type RecordingDevice = {
  screenshot(options?: ScreenshotOptions): Promise<Frame>;
  /**
   * 等画面稳定再截（`WindowsDevice` 有；缺省退回 `screenshot`）。
   * 帧池返回的帧可能滞后一两秒，录制必须用稳定帧，否则点击后的「后帧」还是旧画面。
   */
  screenshotStable?(options?: StableScreenshotOptions): Promise<StableFrame>;
};

export type HookExit = {
  readonly code: number | null;
  readonly stderr: string;
};

export type HookSession = {
  /** 事件流在 stop 行之后结束；钩子崩溃时也会结束，由调用方判定。 */
  readonly events: AsyncIterable<HookEvent>;
  /** 写停止文件；钩子没在期限内退出就结束进程。 */
  stop(): Promise<void>;
  readonly exited: Promise<HookExit>;
};

export type HookLaunchArgs = {
  readonly pid: number;
  readonly hwndHex: string;
  readonly outFile: string;
  readonly stopFile: string;
  readonly parentPid: number;
};

export type HookLauncher = (args: HookLaunchArgs) => Promise<HookSession>;

/* ----------------------------------------------------------------- launcher */

const DEFAULT_START_TIMEOUT_MS = 15_000;
const DEFAULT_TAIL_INTERVAL_MS = 100;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const STDERR_LIMIT = 8_192;

export type PowerShellHookOptions = {
  /** `resources/input-hook/hook.ps1` 的绝对路径。 */
  readonly scriptPath: string;
  readonly powershellPath?: string;
  readonly startTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly tailIntervalMs?: number;
};

type SpawnedHook = {
  readonly child: ChildProcess;
  readonly stderr: () => string;
};

async function readTail(file: string, offset: number): Promise<{ text: string; next: number }> {
  try {
    const bytes = await readFile(file);
    if (bytes.length <= offset) return { text: '', next: offset };
    return { text: bytes.subarray(offset).toString('utf8'), next: bytes.length };
  } catch {
    return { text: '', next: offset };
  }
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * 真实钩子：`powershell -File hook.ps1`，输出写 JSONL 文件，本进程按增量读取。
 *
 * 用文件而不是 stdout：钩子回调里写管道会阻塞消息循环，Windows 会因此摘掉钩子。
 */
export function createPowerShellHookLauncher(options: PowerShellHookOptions): HookLauncher {
  const scriptPath = path.resolve(options.scriptPath);
  const powershell = options.powershellPath ?? 'powershell.exe';
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const tailIntervalMs = options.tailIntervalMs ?? DEFAULT_TAIL_INTERVAL_MS;

  return async (args) => {
    try {
      await access(scriptPath);
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        `input hook script not found: ${scriptPath} (run capyagent from the repository root, or pass --hook / set CAPYAGENT_INPUT_HOOK)`,
        { detail: 'input_hook_unavailable', cause },
      );
    }
    const child = spawn(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-Pid',
        String(args.pid),
        '-Hwnd',
        args.hwndHex,
        '-Out',
        args.outFile,
        '-ParentPid',
        String(args.parentPid),
        '-StopFile',
        args.stopFile,
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stderrText = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < STDERR_LIMIT) stderrText += chunk.toString('utf8');
    });

    const hook: SpawnedHook = { child, stderr: () => stderrText.trim() };
    const exit = Promise.withResolvers<HookExit>();
    child.once('exit', (code) => {
      exit.resolve({ code, stderr: hook.stderr() });
    });
    child.once('error', (error) => {
      stderrText += `\nspawn error: ${error.message}`;
      exit.resolve({ code: null, stderr: hook.stderr() });
    });

    const session: HookSession = {
      events: tailHookEvents(hook, args.outFile, startTimeoutMs, tailIntervalMs),
      async stop() {
        try {
          await writeFile(args.stopFile, 'stop\n', 'utf8');
        } catch {
          // 停止文件写不进去时还有父进程退出兜底；这里不掩盖原始错误。
        }
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill();
        }, stopTimeoutMs);
        timer.unref?.();
      },
      exited: exit.promise,
    };
    return session;
  };
}

async function* tailHookEvents(
  hook: SpawnedHook,
  outFile: string,
  startTimeoutMs: number,
  intervalMs: number,
): AsyncGenerator<HookEvent> {
  let offset = 0;
  let buffered = '';
  let sawStart = false;
  const deadline = Date.now() + startTimeoutMs;

  const guardStart = (event: HookEvent): HookEvent => {
    if (sawStart) return event;
    if (event.t !== 'start') {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        `input hook wrote ${event.t} before its start line; refusing to record`,
        { detail: 'input_hook_unavailable' },
      );
    }
    sawStart = true;
    return event;
  };

  /** 追加一段文本，按换行切出完整事件；`flush` 时把最后半行也当成完整行。 */
  const consume = (text: string, flush: boolean): HookEvent[] => {
    buffered += text;
    const out: HookEvent[] = [];
    let newline = buffered.indexOf('\n');
    while (newline >= 0) {
      const event = parseHookLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (event !== undefined) out.push(guardStart(event));
      newline = buffered.indexOf('\n');
    }
    if (flush) {
      const rest = buffered.trim();
      buffered = '';
      if (rest.length > 0) {
        const event = parseHookLine(rest);
        if (event !== undefined) out.push(guardStart(event));
      }
    }
    return out;
  };

  try {
    while (true) {
      const tail = await readTail(outFile, offset);
      offset = tail.next;
      const events = consume(tail.text, hook.child.exitCode !== null);
      for (const event of events) {
        yield event;
        if (event.t === 'stop') return;
      }

      if (hook.child.exitCode !== null) {
        // 进程已退出：钩子在退出前最后 flush 的那几行可能晚于本次读取，
        // 再读一次并处理尾部半行，避免把「正常停止」误判成「钩子崩溃」。
        await sleep(60);
        const late = await readTail(outFile, offset);
        offset = late.next;
        for (const event of consume(late.text, true)) {
          yield event;
          if (event.t === 'stop') return;
        }
        return;
      }

      if (!sawStart && Date.now() > deadline) {
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          `input hook did not report its window within ${startTimeoutMs}ms${hook.stderr().length > 0 ? `: ${hook.stderr()}` : ''}`,
          { detail: 'input_hook_unavailable' },
        );
      }
      await sleep(intervalMs);
    }
  } finally {
    if (hook.child.exitCode === null) hook.child.kill();
  }
}

/* ----------------------------------------------------------------- recorder */

export type RecordingOptions = {
  /** 默认输出目录 `<dataRoot>/recordings/<traceId>` 的根。 */
  readonly dataRoot: string;
  /** Trace、帧与 JSONL 的落地目录；缺省按 traceId 生成。 */
  readonly outDir?: string;
  /** Trace 的 traceId 与输出目录名；主进程用它把 IPC 的 recordingId 与磁盘状态对齐。 */
  readonly traceId?: string;
  readonly binding: WindowBinding;
  readonly gameProfileRef: GameProfileRef;
  readonly goal: { readonly text: string; readonly taskGoalType: string };
  /** 由组合根构建环境指纹：截图空间与截图方式只有拿到第一帧之后才知道。 */
  readonly envFor: (args: {
    readonly screenshotSpace: { readonly width: number; readonly height: number };
    readonly captureMode: CaptureMode;
  }) => EnvFingerprint;
  readonly device: RecordingDevice;
  readonly openFrames: (dir: string) => FrameSink;
  readonly openStepSink: (filePath: string) => Promise<StepSink>;
  readonly launcher: HookLauncher;
  readonly clock?: { now(): number };
  /** 录注入事件（自动化验收）；缺省只录真人输入。 */
  readonly includeInjected?: boolean;
  /** 结束前再截一帧的间隔，用来剔除闪烁光标。 */
  readonly settleMs?: number;
  /** 等目标窗口到前台的超时；缺省 60s（人要时间切窗口）。 */
  readonly focusTimeoutMs?: number;
  /** 等画面稳定的上限；缺省 5000ms（这台机器一次截图约 2s）。 */
  readonly settleTimeoutMs?: number;
  /** 稳定判定的轮询间隔；缺省 100ms。 */
  readonly settlePollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** 钩子起来之后把停止入口交给调用方（CLI 用它接 Ctrl+C）。 */
  readonly onStarted?: (control: { stop(): Promise<void> }) => void;
  /** 平台判定接缝：缺省 `process.platform`，只给测试在非 Windows CI 上跑同一套逻辑。 */
  readonly platform?: NodeJS.Platform;
};

export type RecordingResult = {
  readonly traceId: string;
  readonly tracePath: string;
  readonly stepsPath: string;
  readonly frameRoot: string;
  readonly steps: number;
  readonly events: number;
  readonly stopReason: HookStopReason;
  readonly stats: MapperStats;
  readonly goalAssertions: number;
  /** 第一条 goal 断言；`capyagent run --mode replay` 需要显式传它。 */
  readonly goalAssertion: Assertion | undefined;
  /** 稳定帧统计：`unsettled` 是超时内没等到「先变化、后连续两帧相同」的帧。 */
  readonly frames: { readonly settled: number; readonly unsettled: number };
};

export type RecordingLifecyclePhase =
  | 'starting'
  | 'active'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type RecordingStopReceipt = {
  readonly tracePath: string;
  readonly steps: number;
  readonly actions: number;
};

export type RecordingLifecycleTask = {
  readonly recordingId: string;
  readonly tracePath: string;
  /** Resolves when the hook has reported start (the recorder's `onStarted` callback). */
  readonly started: Promise<{ stop(): Promise<void> }>;
  readonly done: Promise<RecordingResult>;
  /** Optional immediate stop path when `started` is still pending. */
  readonly forceStop?: () => Promise<void>;
};

export type RecordingLifecycleState = {
  readonly phase: RecordingLifecyclePhase;
  readonly recordingId?: string;
  readonly tracePath?: string;
  readonly receipt?: RecordingStopReceipt;
  readonly code?: string;
  readonly message?: string;
};

type LifecycleEntry = {
  readonly task: RecordingLifecycleTask;
  phase: RecordingLifecyclePhase;
  control: { stop(): Promise<void> } | undefined;
  stopping: Promise<RecordingStopReceipt> | undefined;
  outcome:
    | { readonly ok: true; readonly receipt: RecordingStopReceipt }
    | { readonly ok: false; readonly error: unknown }
    | undefined;
};

/**
 * Recording lifecycle registry (T07): `starting → active → stopping →
 * succeeded|failed|cancelled`. A failure after `onStarted` immediately clears
 * the active entry, repeated stop returns the same outcome/error, and a new
 * recording can start as soon as the failed one is cleared.
 */
export class RecordingLifecycle {
  private readonly entries = new Map<string, LifecycleEntry>();
  private readonly completed = new Map<string, LifecycleEntry>();
  private readonly order: string[] = [];
  private readonly now: () => number;
  private readonly retention: number;
  private readonly onPhase: ((state: RecordingLifecycleState) => void) | undefined;

  constructor(
    options: {
      readonly now?: () => number;
      readonly retention?: number;
      readonly onPhase?: (state: RecordingLifecycleState) => void;
    } = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.retention = options.retention ?? 50;
    this.onPhase = options.onPhase;
  }

  get activeEntry():
    | {
        readonly recordingId: string;
        readonly tracePath: string;
        readonly phase: RecordingLifecyclePhase;
      }
    | undefined {
    for (const entry of this.entries.values()) {
      if (entry.phase === 'starting' || entry.phase === 'active' || entry.phase === 'stopping') {
        return {
          recordingId: entry.task.recordingId,
          tracePath: entry.task.tracePath,
          phase: entry.phase,
        };
      }
    }
    return undefined;
  }

  canStart(): boolean {
    return this.activeEntry === undefined;
  }

  async start(
    task: RecordingLifecycleTask,
  ): Promise<{ readonly recordingId: string; readonly tracePath: string }> {
    if (!this.canStart()) {
      const active = this.activeEntry;
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `已有录制进行中：${active?.recordingId ?? 'unknown'}，请先停止再开始新的录制`,
      );
    }
    const entry: LifecycleEntry = {
      task,
      phase: 'starting',
      control: undefined,
      stopping: undefined,
      outcome: undefined,
    };
    this.entries.set(task.recordingId, entry);
    this.emit(entry);

    // Watch completion independently: a hook that exits after onStarted fails
    // the recording and clears active even if stop() is never called.
    void task.done.then(
      (result) => {
        if (entry.outcome === undefined) {
          const receipt: RecordingStopReceipt = {
            tracePath: result.tracePath,
            steps: result.steps,
            actions: result.stats.taps + result.stats.keys + result.stats.waits,
          };
          entry.outcome = { ok: true, receipt };
          entry.phase = 'succeeded';
          this.emit(entry);
          this.finish(task.recordingId, entry);
        }
      },
      (error: unknown) => {
        if (entry.outcome === undefined) {
          entry.outcome = { ok: false, error };
          entry.phase = 'failed';
          this.emit(entry);
          this.finish(task.recordingId, entry);
        }
      },
    );

    try {
      const control = await task.started;
      entry.control = control;
      if (entry.phase === 'starting') {
        entry.phase = 'active';
        this.emit(entry);
      }
    } catch (error) {
      if (entry.outcome === undefined) {
        entry.outcome = { ok: false, error };
        entry.phase = 'failed';
        this.emit(entry);
        this.finish(task.recordingId, entry);
      }
      throw error;
    }
    return { recordingId: task.recordingId, tracePath: task.tracePath };
  }

  status(recordingId?: string): RecordingLifecycleState {
    const entry =
      recordingId === undefined
        ? ([...this.entries.values()].at(-1) ?? this.latestCompleted())
        : (this.entries.get(recordingId) ?? this.completed.get(recordingId));
    if (entry !== undefined) return this.stateOf(entry);
    return { phase: 'cancelled' };
  }

  stop(recordingId: string): Promise<RecordingStopReceipt> {
    const active = this.entries.get(recordingId);
    if (active === undefined) {
      const done = this.completed.get(recordingId);
      if (done?.outcome !== undefined) {
        return done.outcome.ok
          ? Promise.resolve(done.outcome.receipt)
          : Promise.reject(done.outcome.error);
      }
      return Promise.reject(
        new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `录制不存在或已结束：${recordingId}`),
      );
    }
    if (active.stopping !== undefined) return active.stopping;
    if (active.phase === 'stopping') {
      return Promise.reject(
        new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `录制正在停止：${recordingId}`),
      );
    }
    active.phase = 'stopping';
    this.emit(active);
    const run = this.doStop(active);
    active.stopping = run;
    return run;
  }

  async cancel(recordingId: string): Promise<void> {
    const entry = this.entries.get(recordingId);
    if (entry === undefined) return;
    if (entry.phase === 'succeeded' || entry.phase === 'failed' || entry.phase === 'cancelled')
      return;
    entry.phase = 'cancelled';
    this.emit(entry);
    try {
      if (entry.control !== undefined) await entry.control.stop();
      else await entry.task.forceStop?.();
    } catch {
      // Cancellation is best-effort; done rejection still records failure.
    }
    try {
      await entry.task.done;
    } catch {
      // expected for a cancelled recording
    }
    if (entry.outcome === undefined || entry.outcome.ok) {
      entry.outcome = {
        ok: false,
        error: new CapyAgentError(ERROR.DEVICE_CANCELLED, 'recording cancelled'),
      };
    }
    if (entry.phase === 'cancelled') this.finish(recordingId, entry);
  }

  private async doStop(entry: LifecycleEntry): Promise<RecordingStopReceipt> {
    try {
      const control = entry.control ?? (await entry.task.started);
      entry.control = control;
      await control.stop();
      const result = await entry.task.done;
      const receipt: RecordingStopReceipt = {
        tracePath: result.tracePath,
        steps: result.steps,
        actions: result.stats.taps + result.stats.keys + result.stats.waits,
      };
      entry.outcome = { ok: true, receipt };
      entry.phase = 'succeeded';
      this.emit(entry);
      this.finish(entry.task.recordingId, entry);
      return receipt;
    } catch (error) {
      entry.outcome = { ok: false, error };
      entry.phase = 'failed';
      this.emit(entry);
      this.finish(entry.task.recordingId, entry);
      throw error;
    }
  }

  private finish(recordingId: string, entry: LifecycleEntry): void {
    this.entries.delete(recordingId);
    this.completed.set(recordingId, entry);
    this.order.push(recordingId);
    while (this.order.length > this.retention) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.completed.delete(oldest);
    }
  }

  private latestCompleted(): LifecycleEntry | undefined {
    const last = this.order.at(-1);
    return last === undefined ? undefined : this.completed.get(last);
  }

  private stateOf(entry: LifecycleEntry): RecordingLifecycleState {
    const outcome = entry.outcome;
    return {
      phase: entry.phase,
      recordingId: entry.task.recordingId,
      tracePath: entry.task.tracePath,
      ...(outcome?.ok === true ? { receipt: outcome.receipt } : {}),
      ...(outcome?.ok === false
        ? {
            ...(outcome.error instanceof CapyAgentError ? { code: outcome.error.code } : {}),
            message: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
          }
        : {}),
    };
  }

  private emit(entry: LifecycleEntry): void {
    try {
      this.onPhase?.(this.stateOf(entry));
    } catch {
      // UI observers must not break lifecycle transitions.
    }
  }
}

const DEFAULT_SETTLE_MS = 550;
const DEFAULT_FOCUS_TIMEOUT_MS = 60_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 5_000;
const DEFAULT_SETTLE_POLL_MS = 100;
const SAMPLES_PER_ACTION = 3;
const SAMPLES_PER_GOAL = 3;
const TAP_REGION_SIZE = 0.12;

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function regionAround(x: number, y: number): Region {
  const size = TAP_REGION_SIZE;
  return {
    x: round6(Math.min(Math.max(x - size / 2, 0), 1 - size)),
    y: round6(Math.min(Math.max(y - size / 2, 0), 1 - size)),
    width: size,
    height: size,
  };
}

function traceIdFor(epochMs: number): string {
  const stamp = new Date(epochMs)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `recording-${stamp}`;
}

/**
 * 录一次人工操作。返回时 `trace.jsonl` 与 `trace.json` 都已落盘并校验过契约。
 *
 * 停止只有两种被当作成功：Ctrl+Alt+F12（hotkey）与停止文件（stop_file）。
 * 窗口丢失、钩子崩溃、没有任何动作都抛错，不写「半条」Trace 冒充成功。
 */
export class WindowsInputRecorder {
  private readonly options: RecordingOptions;
  private readonly clock: { now(): number };
  private readonly sleep: (ms: number) => Promise<void>;
  private settledFrames = 0;
  private unsettledFrames = 0;

  constructor(options: RecordingOptions) {
    this.options = options;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.sleep = options.sleep ?? sleep;
  }

  /** 截一张「画面已稳定」的帧；给了 `since` 就要求先看到变化再稳定。 */
  private async captureSettled(since?: FrameRef): Promise<Frame> {
    const stable = this.options.device.screenshotStable;
    const timeoutMs = this.options.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
    const pollMs = this.options.settlePollMs ?? DEFAULT_SETTLE_POLL_MS;
    if (stable === undefined) {
      this.settledFrames += 1;
      return this.options.device.screenshot();
    }
    if (since === undefined) {
      // 没有参照帧时不能用 screenshotStable：它缺省拿设备上一帧当参照，
      // 静态窗口永远等不到「变化」，只能超时返回一张可能过期的帧。
      // 这里按「连续两帧相同」判定稳定。
      let previous = await this.options.device.screenshot();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await this.sleep(pollMs);
        const next = await this.options.device.screenshot();
        if (next.contentHash === previous.contentHash) {
          this.settledFrames += 1;
          return next;
        }
        previous = next;
      }
      this.unsettledFrames += 1;
      return previous;
    }
    const settled = await stable({ since, timeoutMs, pollIntervalMs: pollMs });
    if (settled.stable) this.settledFrames += 1;
    else this.unsettledFrames += 1;
    const { stable: _stable, observedChange, polls, elapsedMs, ...frame } = settled;
    void _stable;
    void observedChange;
    void polls;
    void elapsedMs;
    return frame;
  }

  async record(): Promise<RecordingResult> {
    const options = this.options;
    if ((options.platform ?? process.platform) !== 'win32') {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        `passive recording needs Windows low-level hooks; this host is ${options.platform ?? process.platform}`,
        { detail: 'input_hook_unavailable' },
      );
    }
    this.settledFrames = 0;
    this.unsettledFrames = 0;
    const binding = options.binding;
    const mapper = new InputEventMapper({
      doubleClickMs: 350,
      ...(options.includeInjected === true ? { includeInjected: true } : {}),
    });
    const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;

    const traceId = options.traceId ?? traceIdFor(this.clock.now());
    const outDir =
      options.outDir === undefined
        ? path.join(path.resolve(options.dataRoot), 'recordings', traceId)
        : path.resolve(options.outDir);
    const stepsPath = path.join(outDir, 'trace.jsonl');
    const tracePath = path.join(outDir, 'trace.json');
    const hookFile = path.join(outDir, 'input-events.jsonl');
    const stopFile = path.join(outDir, 'stop.signal');

    const session = await options.launcher({
      pid: binding.pid,
      hwndHex: binding.hwndHex,
      outFile: hookFile,
      stopFile,
      parentPid: process.pid,
    });
    let stopPromise: Promise<void> | undefined;
    const stopSession = (): Promise<void> => {
      stopPromise ??= Promise.resolve(session.stop());
      return stopPromise;
    };
    const reportExited = async (): Promise<HookExit> => {
      try {
        return await session.exited;
      } catch {
        return { code: null, stderr: '' };
      }
    };

    let initialFrame: Frame | undefined;
    let initialDecoded: DecodedPng | undefined;
    let currentRef: FrameRef | undefined;
    let currentDecoded: DecodedPng | undefined;
    let stopReason: HookStopReason | undefined;
    let steps: TraceStep[] = [];
    let baseMs = this.clock.now();
    const frameRoot = path.join(outDir, 'frames');
    const frames = options.openFrames(frameRoot);
    const stepSink = await options.openStepSink(stepsPath);

    try {
      // 先等钩子报出窗口，再截第一帧：钩子没起来就不该开始录。
      const events = session.events[Symbol.asyncIterator]();
      const first = await events.next();
      if (first.done === true || first.value.t !== 'start') {
        const exit = await reportExited();
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          `input hook did not start (exit ${exit.code ?? 'unknown'})${exit.stderr.length > 0 ? `: ${exit.stderr}` : '; no window was reported'}`,
          { detail: 'input_hook_unavailable' },
        );
      }
      baseMs = this.clock.now();

      // 绑定后的第一次截图要连控制器（实测约 4 秒），必须在提示用户操作之前付掉，
      // 否则用户的第一个动作会落在这张「初始帧」里。
      await options.device.screenshot();

      // 先提示、再等目标窗口到前台：Maa 的帧池只给「当前可见」的画面，
      // 窗口不在前台时截到的是旧缓冲（实测：白屏或激活前的界面），
      // 初始帧钉在旧画面上会让 goal 断言永远找不到变化点。
      options.onStarted?.({
        stop: async () => {
          await stopSession();
        },
      });

      const focusTimeoutMs = options.focusTimeoutMs ?? DEFAULT_FOCUS_TIMEOUT_MS;
      const focusDeadline = Date.now() + focusTimeoutMs;
      while (true) {
        const remaining = Math.max(0, focusDeadline - Date.now());
        const timeout = Promise.withResolvers<'timeout'>();
        const timer = setTimeout(() => timeout.resolve('timeout'), remaining);
        timer.unref?.();
        const next = await Promise.race([events.next(), timeout.promise]);
        clearTimeout(timer);
        if (next === 'timeout') {
          throw new CapyAgentError(
            ERROR.ENVIRONMENT_UNSUPPORTED,
            `the target window never became foreground within ${focusTimeoutMs}ms; switch to it and record again`,
            { detail: 'input_hook_unavailable' },
          );
        }
        if (next.done === true) {
          const exit = await reportExited();
          throw new CapyAgentError(
            ERROR.ENVIRONMENT_UNSUPPORTED,
            `input hook ended before the target window became foreground (exit ${exit.code ?? 'unknown'})${exit.stderr.length > 0 ? `: ${exit.stderr}` : ''}`,
            { detail: 'input_hook_unavailable' },
          );
        }
        const event = next.value;
        // 等待期间的事件也要喂给 mapper：结束等待的 focus 行必须让 mapper 知道
        // 窗口已在前台，否则随后的点击会被当成「失焦时的指针事件」丢掉。
        mapper.push(event);
        if (event.t === 'focus' && event.focused) break;
        if (event.t === 'stop') {
          stopReason = event.reason;
          break;
        }
      }

      if (stopReason === undefined) {
        // 丢弃一帧：窗口刚激活时帧池可能还端着上一帧。再等画面稳定。
        await options.device.screenshot();
        const initial = await this.captureSettled();
        const initialRef = await frames.put(initial);
        initialDecoded = decodeFrameOrThrow(initial);
        initialFrame = initial;
        currentRef = initialRef;
        currentDecoded = initialDecoded;
      }

      const collected: TraceStep[] = [];

      let stopElapsedMs: number | undefined;
      for (let next = await events.next(); next.done !== true; next = await events.next()) {
        const event = next.value;
        if (event.t === 'stop') {
          stopReason = event.reason;
          stopElapsedMs = event.elapsedMs;
          break;
        }
        const mapped = mapper.push(event);
        for (const action of mapped) {
          if (currentRef === undefined || currentDecoded === undefined) break;
          const materialized = await this.materialize({
            action,
            baseMs,
            currentRef,
            currentDecoded,
            frames,
            stepSink,
          });
          collected.push(materialized.step);
          currentRef = materialized.afterRef;
          currentDecoded = materialized.afterDecoded;
        }
      }

      if (stopReason === undefined) {
        const exit = await reportExited();
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          `input hook ended without a stop line (exit ${exit.code ?? 'unknown'})${exit.stderr.length > 0 ? `: ${exit.stderr}` : ''}`,
          { detail: 'input_hook_unavailable' },
        );
      }
      if (stopReason === 'window_lost') {
        throw new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, 'the recorded window disappeared', {
          detail: 'window_lost',
        });
      }
      if (stopReason !== 'hotkey' && stopReason !== 'stop_file') {
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          `input hook stopped for ${stopReason}; only a human stop (Ctrl+Alt+F12 or stop file) records a trace`,
          { detail: 'input_hook_unavailable' },
        );
      }

      // 停止前那段没人动的时间：超过阈值就补一个尾随 wait，先落盘再算收尾帧。
      for (const action of mapper.finish(stopElapsedMs)) {
        if (currentRef === undefined || currentDecoded === undefined) break;
        const materialized = await this.materialize({
          action,
          baseMs,
          currentRef,
          currentDecoded,
          frames,
          stepSink,
        });
        collected.push(materialized.step);
        currentRef = materialized.afterRef;
        currentDecoded = materialized.afterDecoded;
      }
      steps = collected;
      if (steps.length === 0) {
        throw new CapyAgentError(
          ERROR.TRACE_INSUFFICIENT,
          `no input was recorded (${mapper.stats().events} events, ${mapper.stats().ignoredInjected} injected, ${mapper.stats().drags ?? 0} drags, ${mapper.stats().wheels ?? 0} wheel actions)`,
          { detail: 'incomplete' },
        );
      }

      // 收尾帧：间隔 settleMs 再截一帧，闪烁光标在两次采样之间会暴露自己。
      // 停止帧单独存成 PNG：Trace 没有「终点帧」字段，但复核时需要看到它。
      const final = await this.captureSettled();
      const finalDecoded = decodeFrameOrThrow(final);
      await this.sleep(settleMs);
      const settled = await options.device.screenshot();
      const settledDecoded = decodeFrameOrThrow(settled);
      await writeFile(path.join(outDir, 'final-frame.png'), final.data);

      if (initialFrame === undefined || initialDecoded === undefined) {
        throw new CapyAgentError(
          ERROR.TRACE_INSUFFICIENT,
          'recording stopped before the first frame was captured',
          { detail: 'incomplete' },
        );
      }
      const goalPoints = samplePixelPoints({
        settled: [finalDecoded, settledDecoded],
        changedFrom: initialDecoded,
        count: SAMPLES_PER_GOAL,
      });
      if (goalPoints.length === 0) {
        throw new CapyAgentError(
          ERROR.TRACE_INSUFFICIENT,
          'the screen never changed during the recording: confirm the target window is in the foreground and fully painted, then record again (a goal assertion cannot be derived from an unchanged screen)',
          { detail: 'goal_not_verified' },
        );
      }
      const goalAssertions = pixelAssertions(goalPoints, { ledgerField: 'screen' });

      const env = options.envFor({
        screenshotSpace: { width: initialFrame.width, height: initialFrame.height },
        captureMode: initialFrame.mode,
      });

      const lastSeq = steps[steps.length - 1]?.seq ?? 0;
      const trace: Trace = traceSchema.parse({
        schemaVersion: 2,
        traceId,
        source: 'recording',
        gameProfileRef: options.gameProfileRef,
        entryAssertions: entryAssertionsFor(steps[0]),
        goal: {
          text: options.goal.text,
          taskGoalType: options.goal.taskGoalType,
          goalAssertions,
        },
        env,
        startedAt: new Date(baseMs).toISOString(),
        endedAt: new Date(this.clock.now()).toISOString(),
        result: 'success',
        steps,
        modelCalls: [],
        userMarks: [
          {
            seq: lastSeq,
            mark: 'success',
            note: `human stop: ${stopReason}`,
          },
        ],
        retention: { pinned: false, referencePins: [] },
      });

      // trace.jsonl 已由 sink 逐条写入；这里只补完整 Trace，编译命令读它。
      await writeFile(tracePath, `${JSON.stringify(trace, null, 2)}\n`, 'utf8');

      return {
        traceId,
        tracePath,
        stepsPath,
        frameRoot: path.join(outDir, 'frames'),
        steps: trace.steps.length,
        events: mapper.stats().events,
        stopReason,
        stats: mapper.stats(),
        goalAssertions: goalAssertions.length,
        goalAssertion: goalAssertions[0],
        frames: { settled: this.settledFrames, unsettled: this.unsettledFrames },
      };
    } finally {
      await stopSession().catch(() => undefined);
    }
  }

  private async materialize(args: {
    readonly action: MappedInput;
    readonly baseMs: number;
    readonly currentRef: FrameRef;
    readonly currentDecoded: DecodedPng;
    readonly frames: FrameSink;
    readonly stepSink: StepSink;
  }): Promise<{
    step: TraceStep;
    afterRef: FrameRef;
    afterDecoded: DecodedPng;
  }> {
    const { action, baseMs, currentRef, currentDecoded, frames, stepSink } = args;
    const after = await this.captureSettled(currentRef);
    const afterRef = await frames.put(after);
    const afterDecoded = decodeFrameOrThrow(after);

    const changed = samplePixelPoints({
      settled: [afterDecoded],
      changedFrom: currentDecoded,
      count: SAMPLES_PER_ACTION,
    });
    const points =
      changed.length > 0
        ? changed
        : samplePixelPoints({ settled: [afterDecoded], count: SAMPLES_PER_ACTION });
    const until: Assertion[] = pixelAssertions(points);

    const startedAtMs = baseMs + action.startedAtMs;
    const durationMs = Math.max(0, Math.round(action.endedAtMs - action.startedAtMs));
    const step: TraceStep = {
      seq: 1,
      startedAt: new Date(startedAtMs).toISOString(),
      durationMs,
      beforeFrame: currentRef,
      afterFrame: afterRef,
      action: recordedActionFor(action, until),
      assertionResults: [],
      status: 'success',
    };
    const seq = await stepSink.appendStep(step);
    return { step: { ...step, seq }, afterRef, afterDecoded };
  }
}

function recordedNormalizedPoint(point: {
  readonly x: number;
  readonly y: number;
}): RecordedTarget {
  return {
    strategy: 'normalized',
    x: round6(point.x),
    y: round6(point.y),
    region: regionAround(point.x, point.y),
  };
}

function recordedActionFor(action: MappedInput, until: Assertion[]): RecordedAction {
  switch (action.kind) {
    case 'tap':
      return {
        kind: 'tap',
        target: recordedNormalizedPoint(action.point),
        ...(action.button === undefined ? {} : { button: action.button }),
        ...(action.count === undefined ? {} : { count: action.count }),
        until,
        sideEffect: 'reversible',
      };
    case 'drag':
      return {
        kind: 'drag',
        target: recordedNormalizedPoint(action.from),
        to: recordedNormalizedPoint(action.to),
        button: action.button,
        durationMs: Math.max(0, Math.round(action.endedAtMs - action.startedAtMs)),
        until,
        sideEffect: 'reversible',
      };
    case 'wheel':
      return {
        kind: 'wheel',
        target: recordedNormalizedPoint(action.point),
        axis: action.axis,
        steps: action.steps,
        until,
        sideEffect: 'reversible',
      };
    case 'key':
      return {
        kind: 'key',
        keys: action.keys.length > 1 ? [action.keys.join('+')] : [...action.keys],
        until,
        sideEffect: 'reversible',
      };
    case 'wait':
      return { kind: 'wait', until, sideEffect: 'readOnly' };
  }
}

function entryAssertionsFor(first: TraceStep | undefined): Assertion[] {
  const target = first?.action.target;
  if (target === undefined) return [];
  if (target.strategy === 'normalized' && target.x !== undefined && target.y !== undefined) {
    return [
      {
        kind: 'element',
        state: 'appears',
        target: { strategy: 'normalized', x: target.x, y: target.y },
        region: target.region ?? { x: 0, y: 0, width: 1, height: 1 },
      },
    ];
  }
  return [];
}
