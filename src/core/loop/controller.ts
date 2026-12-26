import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { CancelStepResult, Correction, RunProgress, RunRequest } from '../../contracts/run.js';
import { LoopControl, type RunControlState } from './control.js';
import type { LoopResult, LoopRunOptions } from './loop.js';

/**
 * 运行控制（TRD §4.3「运行控制接口」）。
 *
 * 三个职责：
 *   1. 运行锁：同一时刻只允许一个活跃运行（F-42 的 `RUN_ALREADY_ACTIVE`）。
 *   2. 取消整个 Loop：中止注入的 AbortSignal。
 *   3. 把 pause / resume / cancelStep / correct / snapshot 转交给 `LoopControl`；
 *      边界判定由循环回填的状态决定，控制器不猜运行状态。
 */

export type { RunControlState } from './control.js';
export { classifyCancelBoundary } from './control.js';

/** 一个活跃运行的句柄。 */
export type RunHandle = {
  readonly runId: string;
  readonly done: Promise<LoopResult>;
  /** 在下一个安全点暂停并写 checkpoint；运行耗时不计暂停时间。 */
  pause(): void;
  /** 从暂停点继续；暂停期间调用也安全（立即生效）。 */
  resume(): void;
  cancelStep(opts: { immediate: boolean }): Promise<CancelStepResult>;
  correct(correction: Correction): void;
  cancelWorker(agentId: string): boolean;
  /** 运行中快照；运行尚未 bind 时为 undefined。 */
  snapshot(): RunProgress | undefined;
  cancel(): void;
};

type ControlledRunArgs = {
  runId: string;
  options: LoopRunOptions;
  control: LoopControl;
};

/** 由组合根注入：跑一次循环，并把控制通道交给它。 */
export type LoopRunner = (args: ControlledRunArgs & { request: RunRequest }) => Promise<LoopResult>;

export type ControlledTask = (args: ControlledRunArgs) => Promise<LoopResult>;

export type RunControllerOptions = {
  /** May be omitted when all requests are resolved inside startTask. */
  run?: LoopRunner;
  clock: { now(): number };
  /**
   * T12: called once when a run settles, succeeds, fails or is aborted. Used to
   * release leases, bindings, observations and foreground tokens on every exit.
   */
  releaseResources?: (args: {
    readonly runId: string;
    readonly aborted: boolean;
    readonly result?: LoopResult;
    readonly error?: unknown;
  }) => void | Promise<void>;
};

/**
 * 单活跃运行的守卫。
 *
 * `start` 在锁被占时抛 `RUN_ALREADY_ACTIVE`（F-42），不排队、不静默丢弃：
 * 调度器与手动启动同时到达时，后到者必须看到明确拒绝，而不是两个 Loop 同时发输入。
 */
export class RunController {
  private active: RunHandle | undefined;
  private readonly run: LoopRunner | undefined;
  private readonly clock: { now(): number };
  private readonly releaseResources: RunControllerOptions['releaseResources'] | undefined;
  private lastReleaseFailure: unknown;

  constructor(options: RunControllerOptions) {
    this.run = options.run;
    this.clock = options.clock;
    this.releaseResources = options.releaseResources;
  }

  /** Last cleanup failure, if any; cleanup never masks the run's own outcome. */
  get cleanupError(): unknown {
    return this.lastReleaseFailure;
  }

  get busy(): boolean {
    return this.active !== undefined;
  }

  get activeRunId(): string | undefined {
    return this.active?.runId;
  }

  /**
   * 启动一次运行。锁被占时抛 `RUN_ALREADY_ACTIVE`。
   * 返回的句柄在运行结束后自动释放锁。
   */
  start(args: {
    request: RunRequest;
    options: LoopRunOptions;
    state?: RunControlState;
  }): RunHandle {
    const run = this.run;
    if (run === undefined) throw new Error('RunController.start requires a configured run handler');
    return this.startTask({ ...args, task: (task) => run({ ...task, request: args.request }) });
  }

  /** Reserve the active slot while the caller resolves a pinned request. */
  startTask(args: {
    options: LoopRunOptions;
    state?: RunControlState;
    task: ControlledTask;
  }): RunHandle {
    if (this.active !== undefined) {
      throw new CapyAgentError(ERROR.RUN_ALREADY_ACTIVE, 'another run is active');
    }

    const runId = args.options.runId ?? `run-${this.clock.now().toString(36)}`;

    // 控制器拥有中止权：`cancel()` 必须真的让运行停下来，而不是只读检查。
    // 调用方的 signal 已经中止时沿用它，避免把「已取消」变成「从头开始」。
    const abort = new AbortController();
    const signal = args.options.signal.aborted ? args.options.signal : abort.signal;
    const control = new LoopControl();
    // 外部状态只是“循环 bind 之前”的兜底；runLoop 一启动就用运行内状态覆盖。
    // 兜底中断不改运行：探测阶段的取消请求会排队，由第一个安全点消费。
    if (args.state !== undefined) control.bind(args.state, () => undefined);
    const options: LoopRunOptions = { ...args.options, runId, signal, control };

    const done = args.task({ runId, options, control });

    const handle: RunHandle = {
      runId,
      done,
      pause() {
        control.pause();
      },
      resume() {
        control.resume();
      },
      async cancelStep(opts) {
        return control.cancelStep(opts);
      },
      correct(correction) {
        control.correct(correction);
      },
      cancelWorker(agentId) {
        return control.cancelWorker(agentId);
      },
      snapshot() {
        return control.snapshot();
      },
      cancel() {
        abort.abort();
      },
    };

    this.active = handle;
    // 释放锁与资源必须同时覆盖成功与失败，且不能再抛出未处理拒绝。
    const releaseActive = (): void => {
      if (this.active === handle) this.active = undefined;
    };
    const settle = (outcome: { result?: LoopResult; error?: unknown }): void => {
      control.unbind();
      if (this.releaseResources === undefined) {
        releaseActive();
        return;
      }
      const finish = (): void => {
        try {
          const pending = this.releaseResources?.({
            runId,
            aborted: signal.aborted,
            ...outcome,
          });
          if (pending !== undefined) {
            void Promise.resolve(pending)
              .catch((error: unknown) => {
                this.lastReleaseFailure = error;
              })
              .finally(releaseActive);
            return;
          }
        } catch (error) {
          this.lastReleaseFailure = error;
        }
        releaseActive();
      };
      finish();
    };
    void done.then(
      (result) => settle({ result }),
      (error: unknown) => settle({ error }),
    );
    return handle;
  }

  cancel(): void {
    this.active?.cancel();
  }

  pause(): boolean {
    if (this.active === undefined) return false;
    this.active.pause();
    return true;
  }

  resume(): boolean {
    if (this.active === undefined) return false;
    this.active.resume();
    return true;
  }

  snapshot(): RunProgress | undefined {
    return this.active?.snapshot();
  }

  /** 注入纠正；无活跃运行时返回 `false`，不报错。 */
  correct(correction: Correction): boolean {
    if (this.active === undefined) return false;
    this.active.correct(correction);
    return true;
  }

  /**
   * 取消当前步骤。无活跃运行时返回 `cancelled_before_input`：
   * 没有在跑的东西，也就没有已发输入需要担心。
   */
  async cancelStep(opts: { immediate: boolean }): Promise<CancelStepResult> {
    if (this.active === undefined) return 'cancelled_before_input';
    return this.active.cancelStep(opts);
  }

  /** Ask the active loop to cancel one subagent by id. */
  cancelWorker(agentId: string): boolean {
    if (this.active === undefined) return false;
    return this.active.cancelWorker(agentId);
  }
}
