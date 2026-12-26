import type { DevicePort, WindowBinding, WindowSummary } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { HostPort } from '../contracts/host.js';
import type { RunEvent } from '../contracts/run.js';
import type { EventSink } from '../core/loop/ports.js';
import {
  DEFAULT_READINESS_POLL_INTERVAL_MS,
  DEFAULT_READINESS_TIMEOUT_MS,
  type WindowReadiness,
  waitForWindowReady,
} from './readiness.js';

/**
 * 启动引导（`docs/HARNESS.md` §5 第 3 项）。
 *
 * 解决的问题：`DevicePort.probe` 要求窗口已经绑定，而一个从「游戏还没开」开始的
 * 运行拿不到窗口句柄，于是在第一次决策前就卡住。这里补上缺失的那一段：
 * 用通用执行层的 `launchApp` 把程序拉起来，再轮询窗口列表直到出现，然后绑定。
 *
 * 三条约束：
 *   1. 已经有一个匹配的窗口时不重新启动——避免把用户正在玩的游戏再开一份。
 *   2. 「还没有窗口」不是错误：设备层用 `DEVICE_WINDOW_NOT_FOUND` 表示“没找到”，
 *      这里必须把它当成空列表继续轮询，否则从「游戏没开」开始的运行永远启动不了。
 *   3. 轮询有上限，超时给明确错误码，不无限等。
 */

export type BootstrapOptions = {
  /** 可执行文件；启动时用它。 */
  readonly executable: string;
  /** 启动参数。 */
  readonly args?: readonly string[];
  /** 工作目录。 */
  readonly cwd?: string;
  /** 等待窗口出现的最长毫秒数，默认 30 000。 */
  readonly timeoutMs?: number;
  /** 轮询间隔毫秒，默认 500。 */
  readonly pollIntervalMs?: number;
  /** 进程名，用于从窗口列表里挑出目标；缺省按可执行文件名推断。 */
  readonly processName?: string;
  /** 窗口类名，用于进一步收窄。 */
  readonly className?: string;
  /**
   * 冷启动就绪门的最长毫秒数，默认 30 000；0 关闭等待。
   * 只有 `launched === true` 才用：复用已有窗口时不动。
   */
  readonly readinessTimeoutMs?: number;
  /** 就绪门的轮询间隔（同时是单次截图稳定的上限），默认 400。 */
  readonly readinessPollIntervalMs?: number;
};

export type BootstrapResult = {
  readonly binding: WindowBinding;
  /** 这次是否由我们启动的进程。 */
  readonly launched: boolean;
  readonly waitedMs: number;
  /** 冷启动就绪等待的结果；复用已有窗口时为 null（没有等待）。 */
  readonly readiness: WindowReadiness | null;
  /** 窗口几何在等待期间变过，`binding` 是就绪后重绑的那一份。 */
  readonly rebound: boolean;
};

/** 从可执行文件路径推出进程名（`C:\a\b\Slay.exe` → `Slay.exe`）。 */
export function processNameOf(executable: string): string {
  const normalized = executable.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base.length > 0 ? base : executable;
}

function matches(
  summary: WindowSummary,
  args: { processName: string; className?: string },
): boolean {
  if (summary.processName.toLowerCase() !== args.processName.toLowerCase()) return false;
  if (args.className !== undefined && summary.className !== args.className) return false;
  // 最小化的窗口也能绑定；但隐藏的应用窗口（无客户区）不能。
  return summary.clientArea.width > 0 && summary.clientArea.height > 0;
}

function isWindowNotFound(error: unknown): boolean {
  return error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND;
}

/**
 * 确保有一个已绑定的窗口。
 *
 * 顺序：先找现成的，找不到才启动，启动后轮询。任何一步失败都给具体错误码。
 */
export async function ensureBoundWindow(args: {
  device: DevicePort;
  host: HostPort;
  gameProfileRef: { id: string; version: string; contentHash: string };
  options: BootstrapOptions;
  /** 时钟注入，便于测试；默认 `Date.now`。 */
  clock?: { now(): number };
  /** 等待注入，便于测试；默认真 sleep。 */
  sleep?: (ms: number) => Promise<void>;
  /** 就绪事件出口；与 `runId` 一起给出时才发事件。 */
  events?: EventSink;
  runId?: string;
  signal?: AbortSignal;
}): Promise<BootstrapResult> {
  const clock = args.clock ?? { now: () => Date.now() };
  const sleep =
    args.sleep ??
    ((ms: number): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const options = args.options;
  const processName = options.processName ?? processNameOf(options.executable);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const started = clock.now();
  const throwIfCancelled = (): void => {
    if (args.signal?.aborted === true) {
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'bootstrap cancelled', { retryable: true });
    }
  };

  const baselineWindowIds = new Set<string>();
  const baselinePids = new Set<number>();
  const findWindow = async (
    preferredPid: number | undefined,
    afterLaunch: boolean,
  ): Promise<WindowSummary | undefined> => {
    throwIfCancelled();
    let windows: WindowSummary[];
    try {
      windows = await args.device.listWindows({
        gameProfileRef: args.gameProfileRef,
        processName,
        ...(options.className === undefined ? {} : { className: options.className }),
        includeMinimized: true,
      });
    } catch (error) {
      // “还没出现”与“绑定失败”是两件事：前者继续等，后者照常抛。
      if (isWindowNotFound(error)) return undefined;
      throw error;
    }
    if (!afterLaunch) {
      for (const summary of windows) {
        baselineWindowIds.add(`${summary.hwndHex.toLowerCase()}|${summary.pid}`);
        baselinePids.add(summary.pid);
      }
    }
    const candidates = windows.filter((summary) =>
      matches(summary, {
        processName,
        ...(options.className === undefined ? {} : { className: options.className }),
      }),
    );
    // 刚启动的进程优先：同一进程名可能有上一份还没退干净的实例。
    const fromLaunch =
      preferredPid === undefined
        ? undefined
        : candidates.find((summary) => summary.pid === preferredPid);
    if (fromLaunch !== undefined) return fromLaunch;
    if (!afterLaunch) {
      if (candidates.length === 0) return undefined;
      if (candidates.length > 1) {
        throw new CapyAgentError(
          ERROR.DEVICE_BINDING_MISMATCH,
          `ambiguous target: ${candidates.length} windows match ${processName}; specify pid, hwndHex, or an exact class`,
          { detail: 'ambiguous_target' },
        );
      }
      return candidates[0];
    }
    // Launcher exit: the launched PID may be gone while its child owns the new
    // window. Accept only a window that did not exist before this launch; never
    // fall back to a pre-existing same-name window.
    const fresh = candidates.filter((summary) => {
      const id = `${summary.hwndHex.toLowerCase()}|${summary.pid}`;
      if (baselineWindowIds.has(id)) return false;
      if (preferredPid !== undefined && summary.pid === preferredPid) return true;
      return !baselinePids.has(summary.pid);
    });
    if (fresh.length > 1) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `ambiguous launched windows: ${fresh.length} new windows match ${processName}`,
        { detail: 'ambiguous_target' },
      );
    }
    return fresh[0];
  };

  let launched = false;
  let waitedMs = 0;
  let rebound = false;
  let window = await findWindow(undefined, false);

  if (window === undefined) {
    throwIfCancelled();
    const launchedApp = await args.host.launch({
      executable: options.executable,
      ...(options.args === undefined ? {} : { args: options.args }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    launched = true;

    for (;;) {
      throwIfCancelled();
      waitedMs = clock.now() - started;
      window = await findWindow(launchedApp.pid, true);
      if (window !== undefined) break;
      if (waitedMs >= timeoutMs) {
        throw new CapyAgentError(
          ERROR.DEVICE_WINDOW_NOT_FOUND,
          `no window for ${processName} within ${timeoutMs}ms of launching ${options.executable}`,
        );
      }
      await sleep(pollIntervalMs);
    }
  }

  let binding = await args.device.bind({
    gameProfileRef: args.gameProfileRef,
    hwndHex: window.hwndHex,
    expected: {
      processName,
      ...(options.className === undefined ? {} : { className: options.className }),
    },
  });

  // 冷启动才等：复用已有窗口时画面早就画好了，等待只会白花时间。
  const readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  let readiness: WindowReadiness | null = null;
  if (launched && readinessTimeoutMs > 0) {
    const emit = (
      phase: 'started' | 'settled' | 'timeout',
      elapsedMs: number,
      polls: number,
    ): void => {
      if (args.events === undefined || args.runId === undefined) return;
      const event: RunEvent = {
        type: 'window.readiness',
        runId: args.runId,
        stepId: '',
        state: 'Probing',
        timestamp: new Date(clock.now()).toISOString(),
        phase,
        elapsedMs: Math.round(elapsedMs),
        polls,
        timeoutMs: readinessTimeoutMs,
      };
      args.events.emit(event);
    };
    readiness = await waitForWindowReady({
      device: args.device,
      clock,
      wait: sleep,
      timeoutMs: readinessTimeoutMs,
      pollIntervalMs: options.readinessPollIntervalMs ?? DEFAULT_READINESS_POLL_INTERVAL_MS,
      ...(args.signal === undefined ? {} : { signal: args.signal }),
      onEvent: emit,
    });

    // 窗口在启动中会改客户区（实测 bind 时 1920x1065，画好菜单后 1922x1080）。
    // 设备内部的绑定期望会自愈，但调用方手里拿的是 bind 那一刻的快照，而探测和
    // 护栏都用这份快照：几何一旧，护栏每轮都会判 window_mode_mismatch。
    // 门结束后按真实几何重绑一次（尺寸没变就不动）。
    const live = await args.device.queryWindowState();
    if (
      live.windowExists &&
      (live.clientArea.width !== binding.clientArea.width ||
        live.clientArea.height !== binding.clientArea.height ||
        live.minimized !== binding.minimized)
    ) {
      binding = await args.device.bind({
        gameProfileRef: args.gameProfileRef,
        hwndHex: window.hwndHex,
        expected: {
          processName,
          ...(options.className === undefined ? {} : { className: options.className }),
        },
      });
      rebound = true;
    }
  }

  return { binding, launched, waitedMs: clock.now() - started, readiness, rebound };
}
