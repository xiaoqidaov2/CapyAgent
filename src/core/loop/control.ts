import type { SideEffectLevel } from '../../contracts/common.js';
import type { CancelStepResult, Correction, RunProgress } from '../../contracts/run.js';

/**
 * 运行控制通道（TRD §4.3「运行控制接口」，§4.10A）。
 *
 * 两条方向：
 *   - 服务层调用 `LoopControl.pause/resume/correct/cancelStep`；
 *   - 循环在每个安全点读取请求并回填自己的状态，控制器不猜运行状态。
 *
 * 取消当前步骤与取消整个 Loop 是两件事：前者只作用于当前一轮，后者由
 * 调用方的 `AbortSignal` 结束运行（RunController 实现）。
 */

/** 运行内部向控制器暴露的最小状态面；控制器不猜测运行状态。 */
export type RunControlState = {
  inputSent(): boolean;
  waiting(): boolean;
  sideEffect(): SideEffectLevel;
};

/** 循环在安全点消费的取消请求；`immediate` 决定是否停止等待后置断言。 */
export type StepCancelRequest = { immediate: boolean };

/** 循环侧通道：只读请求 + 等待恢复。 */
export type LoopControlChannel = {
  /** 循环启动时回填自己的状态与当前步骤中断钩子。 */
  bind(runtime: RunControlState, interrupt: () => void): void;
  /** 待生效的纠正；不消费，由 `consumeCorrection` 在决策处取走。 */
  pendingCorrection(): Correction | undefined;
  /** 取走并清空待生效的纠正；决策处调用一次。 */
  consumeCorrection(): Correction | undefined;
  /** 取走一次步骤取消请求（安全点消费）。 */
  takeCancelStep(): StepCancelRequest | undefined;
  /** 是否有未处理的暂停请求。 */
  pauseRequested(): boolean;
  /** 阻塞到 resume() 被调用；运行取消时 reject AbortError。 */
  whenResumed(signal: AbortSignal): Promise<void>;
  /** 运行发布进行中快照；服务层 `snapshot()` 读它。 */
  publish(progress: RunProgress): void;
  /** Queue cancellation of one subagent; the loop drains it at a safe point. */
  cancelWorker?(agentId: string): boolean;
  /** Drain queued worker cancellations. */
  takeWorkerCancels?(): readonly string[];
  /** Resolves when a worker cancellation is queued; rejects on abort. */
  whenWorkerCancel?(signal: AbortSignal): Promise<void>;
};

/**
 * 一次运行的控制器。服务层持有它调用 pause/resume/correct/cancelStep；
 * `runLoop` 在启动时 `bind` 自己的状态与当前步骤中断钩子，结束时 `unbind`。
 */
export class LoopControl implements LoopControlChannel {
  private runtime: RunControlState | undefined;
  private interrupt: (() => void) | undefined;
  private correction: Correction | undefined;
  private cancel: StepCancelRequest | undefined;
  private paused = false;
  private progress: RunProgress | undefined;
  private readonly resumeWaiters = new Set<() => void>();
  private readonly workerCancels = new Set<string>();
  private readonly workerCancelWaiters = new Set<() => void>();

  /** 由 runLoop 在每一轮重新绑定：钩子总是中断“当前”步骤。 */
  bind(runtime: RunControlState, interrupt: () => void): void {
    this.runtime = runtime;
    this.interrupt = interrupt;
  }

  unbind(): void {
    this.runtime = undefined;
    this.interrupt = undefined;
  }

  /** 运行中快照（report 的运行中投影）；未启动时为 undefined。 */
  snapshot(): RunProgress | undefined {
    return this.progress;
  }

  /** 由 runLoop 在每次提交、暂停与结束前调用。 */
  publish(progress: RunProgress): void {
    this.progress = progress;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    const waiters = [...this.resumeWaiters];
    this.resumeWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  /** `true` 表示运行仍应停在暂停点；无活跃运行或已 resume 时为 `false`。 */
  pauseRequested(): boolean {
    return this.paused;
  }

  whenResumed(signal: AbortSignal): Promise<void> {
    if (!this.paused) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const finish = (): void => {
      this.resumeWaiters.delete(onResume);
      signal.removeEventListener('abort', onAbort);
    };
    const onResume = (): void => {
      finish();
      resolve();
    };
    const onAbort = (): void => {
      finish();
      reject(signal.reason instanceof Error ? signal.reason : abortError());
    };
    if (signal.aborted) {
      onAbort();
      return promise;
    }
    this.resumeWaiters.add(onResume);
    signal.addEventListener('abort', onAbort, { once: true });
    return promise;
  }

  correct(correction: Correction): boolean {
    // 控制器保证只有活跃运行才会调用；未 bind 时也要先记住，等循环启动后生效。
    this.correction = correction;
    return true;
  }

  pendingCorrection(): Correction | undefined {
    return this.correction;
  }

  consumeCorrection(): Correction | undefined {
    const correction = this.correction;
    this.correction = undefined;
    return correction;
  }

  /**
   * 取消当前步骤。边界判定用运行内状态（TRD §4.3 三边界表）：
   * 未发输入立即生效；等待中结束等待；已发输入默认等到验证边界，
   * `immediate` 时停止等待；已发的不可逆/危险步骤进入待确认。
   */
  cancelStep(opts: { immediate: boolean }): CancelStepResult {
    const result = classifyCancelBoundary(this.runtime, opts);
    this.cancel = { immediate: opts.immediate };
    if (result === 'wait_ended' || opts.immediate) this.interrupt?.();
    return result;
  }

  takeCancelStep(): StepCancelRequest | undefined {
    const request = this.cancel;
    this.cancel = undefined;
    return request;
  }

  cancelWorker(agentId: string): boolean {
    this.workerCancels.add(agentId);
    const waiters = [...this.workerCancelWaiters];
    this.workerCancelWaiters.clear();
    for (const resolve of waiters) resolve();
    return true;
  }

  takeWorkerCancels(): readonly string[] {
    if (this.workerCancels.size === 0) return [];
    const ids = [...this.workerCancels];
    this.workerCancels.clear();
    return ids;
  }

  whenWorkerCancel(signal: AbortSignal): Promise<void> {
    if (this.workerCancels.size > 0) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const finish = (): void => {
      this.workerCancelWaiters.delete(onCancel);
      signal.removeEventListener('abort', onAbort);
    };
    const onCancel = (): void => {
      finish();
      resolve();
    };
    const onAbort = (): void => {
      finish();
      reject(signal.reason instanceof Error ? signal.reason : abortError());
    };
    if (signal.aborted) {
      onAbort();
      return promise;
    }
    this.workerCancelWaiters.add(onCancel);
    signal.addEventListener('abort', onAbort, { once: true });
    return promise;
  }
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/* --------------------------------------------------- classified recovery */

/**
 * Failure classes for one dispatched action (T12, §6.9A):
 * - `semantically_invalid`: the model/plan was structurally wrong; feed one
 *   structured reason back and replan once.
 * - `not_sent`: the device proved no input left the process; only then may the
 *   runtime re-observe, re-authorize and retry once.
 * - `sent`: input left the process but verification failed; check the
 *   postcondition first and never replay directly.
 * - `unknown`: outcome cannot be proven either way; persist pending and pause.
 * - `denied` / `cancelled`: terminal immediately.
 */
export type FailureClassification =
  | 'verified'
  | 'semantically_invalid'
  | 'not_sent'
  | 'sent'
  | 'unknown'
  | 'denied'
  | 'cancelled';

export type RecoveryPlan =
  | { readonly kind: 'done' }
  | {
      readonly kind: 'replan';
      readonly classification: 'semantically_invalid';
      readonly detail: string;
      readonly reason: string;
    }
  | {
      readonly kind: 'retry_once';
      readonly classification: 'not_sent';
      readonly requireReobserve: true;
      readonly requireReauthorize: true;
      readonly reason: string;
    }
  | {
      readonly kind: 'check_postcondition';
      readonly classification: 'sent';
      readonly reason: string;
    }
  | {
      readonly kind: 'pause_unknown';
      readonly classification: 'unknown';
      readonly pending: true;
      readonly reason: string;
    }
  | {
      readonly kind: 'stop';
      readonly classification: Exclude<FailureClassification, 'verified'>;
      readonly reason: string;
    };

export type RecoveryClassificationInput = {
  readonly classification: FailureClassification;
  readonly verified?: boolean;
  readonly detail?: string;
  /** Number of semantic replans already consumed for this action intent. */
  readonly replans?: number;
  /** Number of not_sent retries already consumed for this action intent. */
  readonly retries?: number;
  /** Must be true for not_sent to be retryable; a mere claim is not proof. */
  readonly provablyNotDispatched?: boolean;
  /** True once the postcondition was explicitly checked after a send. */
  readonly postconditionChecked?: boolean;
  readonly postconditionPassed?: boolean;
};

export function classifyRecovery(input: RecoveryClassificationInput): RecoveryPlan {
  if (input.verified === true || input.classification === 'verified') return { kind: 'done' };
  const detail = input.detail ?? input.classification;
  switch (input.classification) {
    case 'semantically_invalid': {
      if ((input.replans ?? 0) < 1) {
        return {
          kind: 'replan',
          classification: 'semantically_invalid',
          detail,
          reason: `structured failure: ${detail}`,
        };
      }
      return {
        kind: 'stop',
        classification: 'semantically_invalid',
        reason: `semantic replan limit reached: ${detail}`,
      };
    }
    case 'not_sent': {
      if (input.provablyNotDispatched !== true) {
        return {
          kind: 'pause_unknown',
          classification: 'unknown',
          pending: true,
          reason: `not_sent was claimed without proof of non-dispatch: ${detail}`,
        };
      }
      if ((input.retries ?? 0) < 1) {
        return {
          kind: 'retry_once',
          classification: 'not_sent',
          requireReobserve: true,
          requireReauthorize: true,
          reason: `not sent and proven: ${detail}; re-observe and re-authorize once`,
        };
      }
      return {
        kind: 'stop',
        classification: 'not_sent',
        reason: `not_sent retry limit reached: ${detail}`,
      };
    }
    case 'sent': {
      if (input.postconditionChecked !== true) {
        return {
          kind: 'check_postcondition',
          classification: 'sent',
          reason: `sent but unverified: ${detail}; check the postcondition before any other action`,
        };
      }
      if (input.postconditionPassed === true) return { kind: 'done' };
      return {
        kind: 'stop',
        classification: 'sent',
        reason: `postcondition still false after send: ${detail}`,
      };
    }
    case 'unknown':
      return {
        kind: 'pause_unknown',
        classification: 'unknown',
        pending: true,
        reason: `dispatch outcome unknown: ${detail}`,
      };
    case 'denied':
    case 'cancelled':
      return {
        kind: 'stop',
        classification: input.classification,
        reason: `${input.classification}: ${detail}`,
      };
    default: {
      const exhaustive: never = input.classification;
      return {
        kind: 'stop',
        classification: 'unknown',
        reason: `unclassified failure: ${String(exhaustive)}`,
      };
    }
  }
}

/** Track the single replan and retry allowed for each action. */
export class RecoveryTracker {
  private readonly replans = new Map<string, number>();
  private readonly retries = new Map<string, number>();
  private pendingUnknown: { readonly key: string; readonly detail: string } | undefined;

  get paused(): boolean {
    return this.pendingUnknown !== undefined;
  }

  get pending(): { readonly key: string; readonly detail: string } | undefined {
    return this.pendingUnknown;
  }

  clearPending(): void {
    this.pendingUnknown = undefined;
  }

  plan(key: string, input: RecoveryClassificationInput): RecoveryPlan {
    if (this.pendingUnknown !== undefined) {
      // An unknown outcome freezes further dispatch decisions until the pending
      // action is explicitly verified or cleared by investigation.
      if (key === this.pendingUnknown.key && input.verified === true) {
        this.pendingUnknown = undefined;
        return { kind: 'done' };
      }
      return {
        kind: 'pause_unknown',
        classification: 'unknown',
        pending: true,
        reason: `investigation required for ${this.pendingUnknown.key}: ${this.pendingUnknown.detail}`,
      };
    }
    const plan = classifyRecovery({
      ...input,
      replans: input.replans ?? this.replans.get(key) ?? 0,
      retries: input.retries ?? this.retries.get(key) ?? 0,
    });
    if (plan.kind === 'replan') {
      this.replans.set(key, (this.replans.get(key) ?? 0) + 1);
    } else if (plan.kind === 'retry_once') {
      this.retries.set(key, (this.retries.get(key) ?? 0) + 1);
    } else if (plan.kind === 'pause_unknown') {
      this.pendingUnknown = { key, detail: input.detail ?? input.classification };
    } else if (plan.kind === 'done') {
      this.pendingUnknown = undefined;
    }
    return plan;
  }

  reset(key?: string): void {
    if (key === undefined) {
      this.replans.clear();
      this.retries.clear();
      this.pendingUnknown = undefined;
      return;
    }
    this.replans.delete(key);
    this.retries.delete(key);
  }
}

/**
 * 边界判定（TRD §4.3 三边界表）。
 *
 * 只看运行内状态，不做猜测：已发输入且副作用是 `irreversible`/`dangerous`
 * 且要求立即中断时，必须走待确认，不能仅标 `interrupted` 后继续。
 */
export function classifyCancelBoundary(
  state: RunControlState | undefined,
  opts: { immediate: boolean },
): CancelStepResult {
  if (state === undefined) return 'cancelled_before_input';
  if (!state.inputSent()) {
    // 边界 A（未发输入）或 B（等待中）：都不撤回任何东西。
    return state.waiting() ? 'wait_ended' : 'cancelled_before_input';
  }

  const sideEffect = state.sideEffect();
  if ((sideEffect === 'irreversible' || sideEffect === 'dangerous') && opts.immediate) {
    return 'interrupted_pending_confirmation';
  }

  // 其余已发情形：等断言或本步 timeoutMs 到期，在下一轮决策前生效。
  return 'deferred_to_verify_boundary';
}
