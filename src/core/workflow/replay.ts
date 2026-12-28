import type { RelPoint } from '../../contracts/common.js';
import type { Frame } from '../../contracts/device.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { AgentAction, QuerySpec } from '../../contracts/model.js';
import type { RunRequest } from '../../contracts/run.js';
import type {
  Assertion,
  BackoffPolicy,
  StepFailurePolicy,
  TargetAnchor,
  Workflow,
  WorkflowStep,
} from '../../contracts/workflow.js';
import type { ReplayDecision, ReplaySource } from '../loop/loop.js';
import type { AssertionEvaluator } from '../loop/ports.js';

/**
 * Deterministic Workflow → `ReplaySource` bridge (TRD §4.2, §5.1–§5.4, §8.9A).
 *
 * The loop asks for one structured action per round; this source answers from the
 * compiled Workflow instead of a model, which is what makes a rerun cost zero
 * model calls (LY-07). It reads no clock and queries no system state: the only
 * observation it uses is the frame the run already captured, handed in by the
 * caller, and every decision is a pure function of that frame plus the plan.
 *
 * Action bridge (two shapes, one meaning):
 *
 * | WorkflowAction | AgentAction  |
 * | -------------- | ------------ |
 * | `click`        | `tap`        |
 * | `key`          | `key`        |
 * | `waitFor`      | `wait`       |
 * | `assert`       | `queryState` |
 * | `checkpoint`   | none         |
 * | `branch`       | none (case expanded) |
 * | `repeat`       | none (body expanded) |
 * | `abort`        | none (run stops)     |
 *
 * Control steps are expanded in place: they produce no round of their own, so
 * `report.actions` counts exactly the rounds this source asked the loop for.
 *
 * Preconditions use the current observation and strict postconditions use the
 * loop's verdict for the dispatched action. A failure follows the step's
 * `onFailure` policy; `retry` is realized as a
 * declared `backoff` wait, so the retried action is re-observed and re-guarded by
 * the loop (TRD §4.10A) instead of being dispatched twice back to back.
 *
 * Documented readings of §5.1's assertion matrix:
 *
 * - Control steps (`branch`/`repeat`/`checkpoint`) check their `preconditions`
 *   when they are reached, but never emit an action, so a `retry` policy on a
 *   control step cannot be honored and is an explicit error rather than a
 *   silent second expansion.
 * - Their `postconditions` are not evaluated here: the table assigns them to the
 *   selected case's first step and to the last iteration of a `repeat`.
 * - `abort` stops unconditionally; conditional termination is a `branch` to an
 *   `abort` case.
 */

/** Resolution of a `template`/`ocr` anchor; the caller owns the recognizer. */
export interface AnchorResolver {
  resolve(anchor: TargetAnchor): Promise<RelPoint | undefined>;
}

export type WorkflowFailureStage = 'precondition' | 'postcondition';

/** What the replay decided, for the run report and for tests. */
export type WorkflowReplayReport = {
  /** Actions handed to the loop; one action is one loop round. */
  actions: number;
  /** Leaf steps whose action was emitted, in order (a retry repeats an id). */
  executedStepIds: string[];
  /** Steps whose postconditions were verified before the replay stopped. */
  verifiedStepIds: string[];
  checkpoints: string[];
  branches: { stepId: string; caseId: string }[];
  repeats: { stepId: string; iterations: number }[];
  failures: { stepId: string; stage: WorkflowFailureStage; policy: StepFailurePolicy }[];
  retries: { stepId: string; attempt: number; delayMs: number }[];
  abort?: { stepId: string; reasonCode: string; message: string };
};

export type WorkflowReplayOptions = {
  workflow: Workflow;
  request: RunRequest;
  assertions: AssertionEvaluator;
  /** Latest frame the run observed. `undefined` before the first observation. */
  frame: () => Frame | undefined;
  signal: AbortSignal;
  assertionTimeoutMs?: number;
  /** Required only for `template`/`ocr` click targets. */
  resolver?: AnchorResolver;
  /** Rounds already committed by the checkpoint; those actions are not replayed. */
  skipActions?: number;
  /** UI replay that completes the selected sequence and trusts only recorded loop verification. */
  strictReplay?: boolean;
};

type AttemptStage = 'pre' | 'post' | 'backoff';

type Attempt = {
  step: WorkflowStep;
  attempts: number;
  stage: AttemptStage;
};

/** One list of steps being walked; `remaining > 1` is a `repeat` body. */
type PlanFrame = {
  steps: readonly WorkflowStep[];
  index: number;
  remaining: number;
};

/** Declared backoff for the n-th retry (1-based), clamped to `maxMs` (TRD §3.4). */
export function backoffDelay(policy: BackoffPolicy, attempt: number): number {
  const raw = policy.baseMs * policy.factor ** (attempt - 1);
  return Math.min(policy.maxMs, Math.max(policy.baseMs, Math.round(raw)));
}

function unreachable(message: string): never {
  throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, message);
}

export class WorkflowReplaySource implements ReplaySource {
  readonly report: WorkflowReplayReport = {
    actions: 0,
    executedStepIds: [],
    verifiedStepIds: [],
    checkpoints: [],
    branches: [],
    repeats: [],
    failures: [],
    retries: [],
  };

  private readonly workflow: Workflow;
  private readonly assertions: AssertionEvaluator;
  private readonly frame: () => Frame | undefined;
  private readonly signal: AbortSignal;
  private readonly assertionTimeoutMs: number;
  private readonly resolver: AnchorResolver | undefined;
  private readonly strictReplay: boolean;
  private readonly stack: PlanFrame[] = [];
  private current: Attempt | undefined;
  private skipActions: number;
  private completionEmitted = false;

  constructor(options: WorkflowReplayOptions) {
    this.workflow = options.workflow;
    this.assertions = options.assertions;
    this.frame = options.frame;
    this.signal = options.signal;
    this.assertionTimeoutMs = options.assertionTimeoutMs ?? 2_000;
    this.resolver = options.resolver;
    this.strictReplay = options.strictReplay === true;
    this.skipActions = Math.max(0, options.skipActions ?? 0);
    this.stack.push({ steps: options.workflow.steps, index: 0, remaining: 1 });
  }

  async next(args?: Parameters<ReplaySource['next']>[0]): Promise<ReplayDecision | undefined> {
    for (;;) {
      // 1. Close out the step whose action the loop just ran.
      const inFlight = this.current;
      if (inFlight !== undefined && inFlight.stage !== 'pre') {
        if (inFlight.stage === 'backoff') {
          // The declared backoff elapsed; re-enter at the precondition check so the
          // retried action is decided from a fresh observation (TRD §4.10A).
          inFlight.stage = 'pre';
        } else {
          const passed = this.strictReplay
            ? args?.previousVerifyPassed
            : (await this.check(inFlight.step.postconditions)) === 'passed';
          if (passed === undefined) {
            throw new CapyAgentError(ERROR.WORKFLOW_ASSERTION_FAILED, '上一复演步骤未取得验证结果');
          }
          if (!passed) {
            this.report.failures.push({
              stepId: inFlight.step.stepId,
              stage: 'postcondition',
              policy: inFlight.step.onFailure,
            });
            const retry = await this.applyFailure(inFlight, 'postcondition');
            if (retry !== undefined) return retry;
            continue;
          }
          this.report.verifiedStepIds.push(inFlight.step.stepId);
          this.current = undefined;
        }
      }

      // 2. Check the arrived step's preconditions, then hand its action to the loop.
      const arrived = this.current;
      if (arrived !== undefined) {
        if ((await this.check(arrived.step.preconditions)) === 'failed') {
          this.report.failures.push({
            stepId: arrived.step.stepId,
            stage: 'precondition',
            policy: arrived.step.onFailure,
          });
          const retry = await this.applyFailure(arrived, 'precondition');
          if (retry !== undefined) return retry;
          continue;
        }
        arrived.stage = 'post';
        return await this.emit(arrived.step);
      }

      // 3. Pull the next step; containers expand in place.
      const step = this.pull();
      if (step === undefined) {
        if (this.strictReplay && !this.completionEmitted) {
          this.report.actions += 1;
          this.completionEmitted = true;
          return {
            action: {
              kind: 'done',
              reason: 'Workflow 已执行完毕，核验目标断言',
              expectedPost: [],
              sideEffect: 'readOnly',
            },
            source: 'workflow',
          };
        }
        // Non-strict reruns already evaluate the goal on each verified frame.
        throw new CapyAgentError(
          ERROR.WORKFLOW_ASSERTION_FAILED,
          'workflow finished without reaching the goal assertions',
          { detail: 'goal_not_verified' },
        );
      }
      const action = step.action;
      if (action.kind === 'checkpoint' || action.kind === 'branch' || action.kind === 'repeat') {
        const ready = await this.checkControlPreconditions(step);
        if (this.strictReplay && !ready) continue;
      }
      switch (action.kind) {
        case 'checkpoint':
          this.report.checkpoints.push(action.label);
          continue;
        case 'branch': {
          const caseId = await this.selectCase(step);
          const chosen = action.cases.find((candidate) => candidate.caseId === caseId);
          if (chosen === undefined) {
            unreachable(`branch ${step.stepId} selected an undeclared case: ${caseId}`);
          }
          this.report.branches.push({ stepId: step.stepId, caseId });
          this.stack.push({ steps: chosen.steps, index: 0, remaining: 1 });
          continue;
        }
        case 'repeat':
          this.report.repeats.push({ stepId: step.stepId, iterations: action.maxIterations });
          this.stack.push({ steps: action.body, index: 0, remaining: action.maxIterations });
          continue;
        case 'abort': {
          const record = {
            stepId: step.stepId,
            reasonCode: action.reasonCode,
            message: action.message,
          };
          this.report.abort = record;
          throw new CapyAgentError(
            ERROR.WORKFLOW_ASSERTION_FAILED,
            `workflow aborted (${record.reasonCode}): ${record.message}`,
            { detail: 'workflow_aborted' },
          );
        }
        default:
          // 恢复：checkpoint 已提交的轮次直接跨过，不重发输入（TRD §4.6）。
          if (this.skipActions > 0) {
            this.skipActions -= 1;
            continue;
          }
          this.current = { step, attempts: 0, stage: 'pre' };
          continue;
      }
    }
  }

  // ------------------------------------------------------------------ plan

  private pull(): WorkflowStep | undefined {
    for (;;) {
      const frame = this.stack.at(-1);
      if (frame === undefined) return undefined;
      if (frame.index >= frame.steps.length) {
        if (frame.remaining > 1) {
          frame.remaining -= 1;
          frame.index = 0;
          continue;
        }
        this.stack.pop();
        continue;
      }
      const step = frame.steps[frame.index];
      frame.index += 1;
      if (step === undefined) return undefined;
      return step;
    }
  }

  private async selectCase(step: WorkflowStep): Promise<string> {
    if (step.action.kind !== 'branch') {
      unreachable(`step ${step.stepId} is not a branch`);
    }
    for (const candidate of step.action.cases) {
      if ((await this.check(candidate.when)) === 'passed') return candidate.caseId;
    }
    const fallback = step.action.defaultCaseId;
    if (fallback !== undefined) return fallback;
    throw new CapyAgentError(
      ERROR.WORKFLOW_ASSERTION_FAILED,
      `branch ${step.stepId} matched no case and declares no defaultCaseId`,
      { detail: 'branch_no_match' },
    );
  }

  private async checkControlPreconditions(step: WorkflowStep): Promise<boolean> {
    if ((await this.check(step.preconditions)) === 'passed') return true;
    this.report.failures.push({
      stepId: step.stepId,
      stage: 'precondition',
      policy: step.onFailure,
    });
    switch (step.onFailure) {
      case 'skip':
        return false;
      case 'branch': {
        const handler = step.failureHandler;
        if (handler === undefined) {
          unreachable(`step ${step.stepId} declares onFailure=branch without a failureHandler`);
        }
        this.stack.push({ steps: handler, index: 0, remaining: 1 });
        return false;
      }
      case 'retry':
        throw new CapyAgentError(
          ERROR.WORKFLOW_ASSERTION_FAILED,
          `control step ${step.stepId} cannot retry a precondition failure: it emits no action`,
          { detail: 'control_step_retry_unsupported' },
        );
      case 'stop':
        throw new CapyAgentError(
          ERROR.WORKFLOW_ASSERTION_FAILED,
          `step ${step.stepId} failed its precondition and onFailure=stop`,
          { detail: 'precondition_failed' },
        );
    }
  }

  // -------------------------------------------------------------- failures

  private async applyFailure(
    attempt: Attempt,
    stage: WorkflowFailureStage,
  ): Promise<ReplayDecision | undefined> {
    const step = attempt.step;
    switch (step.onFailure) {
      case 'stop':
        throw new CapyAgentError(
          ERROR.WORKFLOW_ASSERTION_FAILED,
          `step ${step.stepId} failed its ${stage} and onFailure=stop`,
          { detail: stage === 'precondition' ? 'precondition_failed' : 'postcondition_failed' },
        );
      case 'skip':
        this.current = undefined;
        return undefined;
      case 'branch': {
        const handler = step.failureHandler;
        if (handler === undefined) {
          unreachable(`step ${step.stepId} declares onFailure=branch without a failureHandler`);
        }
        this.current = undefined;
        this.stack.push({ steps: handler, index: 0, remaining: 1 });
        return undefined;
      }
      case 'retry': {
        attempt.attempts += 1;
        if (attempt.attempts > step.maxRetries) {
          throw new CapyAgentError(
            ERROR.WORKFLOW_ASSERTION_FAILED,
            `step ${step.stepId} exhausted ${step.maxRetries} retries after a ${stage} failure`,
            { detail: 'retries_exhausted' },
          );
        }
        const delayMs = backoffDelay(step.backoff, attempt.attempts);
        this.report.retries.push({ stepId: step.stepId, attempt: attempt.attempts, delayMs });
        attempt.stage = 'backoff';
        return this.backoffAction(step, delayMs);
      }
    }
  }

  private backoffAction(step: WorkflowStep, delayMs: number): ReplayDecision {
    const until = step.preconditions.length > 0 ? step.preconditions : step.postconditions;
    if (until.length === 0) {
      unreachable(`step ${step.stepId} failed without any assertion to wait on`);
    }
    this.report.actions += 1;
    return {
      source: 'workflow',
      action: {
        kind: 'wait',
        until,
        timeoutMs: delayMs,
        expectedPost: until,
        sideEffect: 'readOnly',
        reason: `backoff ${delayMs}ms for ${step.stepId}`,
      },
    };
  }

  // ---------------------------------------------------------------- action

  private async emit(step: WorkflowStep): Promise<ReplayDecision> {
    this.report.actions += 1;
    const action = await this.toAction(step);
    this.report.executedStepIds.push(step.stepId);
    return { action, source: 'workflow' };
  }

  private async toAction(step: WorkflowStep): Promise<AgentAction> {
    const action = step.action;
    switch (action.kind) {
      case 'click':
        return {
          kind: 'tap',
          target: await this.resolveTarget(step, action.target),
          ...(this.workflow.compatibility.platform !== 'linux' || action.button === undefined
            ? {}
            : { button: action.button }),
          ...(this.workflow.compatibility.platform !== 'linux' || action.count === undefined
            ? {}
            : { count: action.count }),
          expectedPost: step.postconditions,
          sideEffect: step.sideEffect,
          reason: step.name,
        };
      case 'drag':
        if (this.workflow.compatibility.platform !== 'linux') break;
        return {
          kind: 'drag',
          from: await this.resolveTarget(step, action.from),
          to: await this.resolveTarget(step, action.to),
          button: action.button,
          durationMs: action.durationMs,
          expectedPost: step.postconditions,
          sideEffect: step.sideEffect,
          reason: step.name,
        };
      case 'hold':
        if (this.workflow.compatibility.platform !== 'linux') break;
        return {
          kind: 'hold',
          key: action.key,
          durationMs: action.durationMs,
          expectedPost: step.postconditions,
          sideEffect: step.sideEffect,
          reason: step.name,
        };
      case 'wheel':
        if (this.workflow.compatibility.platform !== 'linux') break;
        return {
          kind: 'wheel',
          at: {
            target: await this.resolveTarget(step, action.target),
            axis: action.axis,
            steps: action.steps,
          },
          expectedPost: step.postconditions,
          sideEffect: step.sideEffect,
          reason: step.name,
        };
      case 'key':
        return {
          kind: 'key',
          keys: action.keys,
          expectedPost: step.postconditions,
          sideEffect: step.sideEffect,
          reason: step.name,
        };
      case 'waitFor':
        return {
          kind: 'wait',
          until: this.requireAssertions(step, step.postconditions),
          timeoutMs: step.timeoutMs,
          expectedPost: step.postconditions,
          sideEffect: step.sideEffect,
          reason: `${step.name} (poll ${action.pollIntervalMs}ms)`,
        };
      case 'assert':
        return {
          kind: 'queryState',
          query: this.queryFor(step),
          expectedPost: step.postconditions,
          sideEffect: step.sideEffect,
          reason: step.name,
        };
      default:
        break;
    }
    return unreachable(`step ${step.stepId} (${action.kind}) produces no action`);
  }

  /**
   * `normalized`/`fixed` coordinates travel unchanged (the guard resolves them);
   * a `template`/`ocr` anchor is resolved here only when a recognizer is
   * injected, otherwise it travels unchanged for the observation layer to
   * resolve — never guessed into a coordinate.
   */
  private async resolveTarget(step: WorkflowStep, target: TargetAnchor): Promise<TargetAnchor> {
    if (target.strategy === 'normalized' || target.strategy === 'fixed') return target;
    const resolver = this.resolver;
    if (resolver === undefined) return target;
    const point = await resolver.resolve(target);
    if (point === undefined) {
      throw new CapyAgentError(
        ERROR.MODEL_ACTION_INVALID,
        `step ${step.stepId}: anchor not found`,
        {
          detail: 'anchor_not_found',
        },
      );
    }
    return { strategy: 'normalized', x: point.x, y: point.y };
  }

  private requireAssertions(step: WorkflowStep, assertions: Assertion[]): Assertion[] {
    if (assertions.length === 0) {
      unreachable(`step ${step.stepId} (${step.action.kind}) needs postconditions`);
    }
    return assertions;
  }

  /** Ledger fields the step declares, so a `queryState` asks for what it asserts. */
  private queryFor(step: WorkflowStep): QuerySpec {
    const fields: string[] = [];
    for (const assertion of step.postconditions) {
      // Combined assertions carry no ledger field of their own (§5.2).
      const field =
        assertion.kind === 'all' || assertion.kind === 'any' || assertion.kind === 'not'
          ? undefined
          : assertion.ledgerField;
      if (field !== undefined && !fields.includes(field)) fields.push(field);
    }
    return fields.length === 0 ? {} : { fields };
  }

  // ------------------------------------------------------------ assertions

  private async check(assertions: readonly Assertion[]): Promise<'passed' | 'failed'> {
    if (assertions.length === 0) return 'passed';
    const frame = this.frame();
    if (frame === undefined) {
      throw new CapyAgentError(
        ERROR.WORKFLOW_ASSERTION_FAILED,
        'no observed frame is available to evaluate assertions against',
        { detail: 'frame_missing' },
      );
    }
    const evaluation = await this.assertions.evaluate({
      assertions: [...assertions],
      frame,
      timeoutMs: this.assertionTimeoutMs,
      signal: this.signal,
    });
    return evaluation.passed ? 'passed' : 'failed';
  }
}
