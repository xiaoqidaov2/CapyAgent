import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Region, SideEffectLevel } from '../../contracts/common.js';
import type { EnvFingerprint } from '../../contracts/device.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { AgentAction } from '../../contracts/model.js';
import type { RunRequest } from '../../contracts/run.js';
import type { RecordedTarget, Trace, TraceStep } from '../../contracts/trace.js';
import { traceSchema } from '../../contracts/trace.js';
import type { Assertion, TargetAnchor, WorkflowStep } from '../../contracts/workflow.js';
import type { ReplayDecision, ReplaySource } from '../loop/loop.js';
import { readTrace } from '../trace/trace-sink.js';

/**
 * Trace → deterministic decision source (TRD §4.3, §4.10, §5.5).
 *
 * Record and replay runs share the loop, the guard and the verifier with
 * exploration; only the decision source differs. This source answers in the
 * recorded order and never calls a model (LY-07). A recorded action the trace
 * cannot reconstruct (host payloads, evidence refs) stops the run with
 * `TRACE_INSUFFICIENT` instead of being skipped or invented.
 *
 * `record` labels the decisions `human` (a person produced the action journal);
 * `replay`/`rerun` labels them `workflow` (deterministic re-execution).
 */

export type TraceDecisionSource = 'human' | 'workflow';

function unreconstructable(step: TraceStep, why: string): CapyAgentError {
  return new CapyAgentError(
    ERROR.TRACE_INSUFFICIENT,
    `trace step ${step.seq} (${step.action.kind}) cannot be replayed: ${why}`,
    { detail: 'action_not_reconstructable' },
  );
}

function targetFromRecorded(step: TraceStep, target: RecordedTarget): TargetAnchor {
  // Recorded targets may omit the region; the whole frame is the truthful default.
  const region: Region = target.region ?? { x: 0, y: 0, width: 1, height: 1 };
  switch (target.strategy) {
    case 'normalized':
      if (target.x === undefined || target.y === undefined) {
        throw unreconstructable(step, 'normalized target has no coordinates');
      }
      return { strategy: 'normalized', x: target.x, y: target.y };
    case 'template':
      if (target.templateId === undefined) {
        throw unreconstructable(step, 'template target has no templateId');
      }
      return { strategy: 'template', templateId: target.templateId, region, threshold: 0.9 };
    case 'ocr':
      if (target.text === undefined) {
        throw unreconstructable(step, 'ocr target has no text');
      }
      return { strategy: 'ocr', mode: 'contains', text: target.text, region };
  }
}

type ActionCommon = {
  expectedPost: Assertion[];
  sideEffect: SideEffectLevel;
  reason: string;
};

/**
 * One recorded action → the structured action the loop would have received.
 * Fields the Trace does not store (expectedPost, host payloads) are either
 * empty or an explicit `TRACE_INSUFFICIENT`.
 */
export function actionFromTraceStep(step: TraceStep): AgentAction {
  const common: ActionCommon = {
    expectedPost: [],
    sideEffect: step.action.sideEffect,
    reason: step.action.reason ?? `replay ${step.action.kind}`,
  };
  switch (step.action.kind) {
    case 'tap': {
      const target = step.action.target;
      if (target === undefined) throw unreconstructable(step, 'tap has no recorded target');
      return {
        kind: 'tap',
        ...common,
        target: targetFromRecorded(step, target),
        ...(step.action.button ? { button: step.action.button } : {}),
        ...(step.action.count ? { count: step.action.count } : {}),
      };
    }
    case 'key': {
      const keys = step.action.keys;
      if (keys === undefined || keys.length === 0) {
        throw unreconstructable(step, 'key has no recorded keys');
      }
      return { kind: 'key', ...common, keys };
    }
    case 'wait': {
      const until = step.action.until;
      if (until === undefined || until.length === 0) {
        throw unreconstructable(step, 'wait has no recorded assertions');
      }
      return { kind: 'wait', ...common, until };
    }
    case 'queryState':
      // The query spec is not part of the recorded action; an empty spec means
      // "the whole ledger", which is the truthful reading of a ledger query.
      return { kind: 'queryState', ...common, query: {} };
    case 'screenshot':
      return { kind: 'screenshot', ...common };
    case 'done':
      return { kind: 'done', ...common };
    case 'fetchEvidence':
      throw unreconstructable(step, 'fetchEvidence refs are not stored in the Trace');
    default:
      throw unreconstructable(step, 'host-action payloads are not stored in the Trace');
  }
}

export type LinuxRecording = Trace & {
  env: Extract<EnvFingerprint, { platform: 'linux' }>;
  gameProfileRef: NonNullable<Trace['gameProfileRef']>;
  goal: NonNullable<Trace['goal']>;
  targetExecutable: string;
  entryAssertions: Assertion[];
};

export function assertLinuxRecording(trace: Trace): asserts trace is LinuxRecording {
  const { env } = trace;
  if (
    trace.schemaVersion !== 2 ||
    trace.source !== 'recording' ||
    trace.result !== 'success' ||
    trace.endedAt === undefined ||
    trace.steps.length === 0 ||
    trace.targetExecutable === undefined ||
    trace.gameProfileRef === undefined ||
    (trace.goal?.goalAssertions.length ?? 0) === 0 ||
    (trace.entryAssertions?.length ?? 0) === 0 ||
    env === undefined ||
    !('platform' in env) ||
    env.platform !== 'linux' ||
    env.backend !== 'x11'
  ) {
    throw new CapyAgentError(
      ERROR.TRACE_INSUFFICIENT,
      '需要完整成功的 Linux X11 录制、目标程序及入口/目标断言',
    );
  }
}

function exactPoint(step: TraceStep, target: RecordedTarget | undefined): TargetAnchor {
  if (
    target?.strategy !== 'normalized' ||
    target.x === undefined ||
    target.y === undefined ||
    target.templateId !== undefined ||
    target.text !== undefined ||
    target.region !== undefined
  ) {
    throw unreconstructable(step, '缺少原始归一化坐标');
  }
  return { strategy: 'normalized', x: target.x, y: target.y };
}

// The X11 input helper accepts at most four keycodes per invocation.
const X11_MAX_KEYS = 4;

function unsupportedKeys(keys: readonly string[]): boolean {
  return keys.length > X11_MAX_KEYS || keys.some((key) => /[\p{Cc}\p{Cf}]/u.test(key));
}

/** Check even conditional paths before an earlier step can change the target. */
export function assertLinuxWorkflowInputs(steps: readonly WorkflowStep[]): void {
  for (const step of steps) {
    const { action } = step;
    if (
      (action.kind === 'key' && unsupportedKeys(action.keys)) ||
      (action.kind === 'hold' && unsupportedKeys([action.key]))
    ) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        `X11 无法发送步骤 ${step.stepId} 的按键；未执行复演`,
      );
    }
    if (action.kind === 'branch') {
      for (const path of action.cases) assertLinuxWorkflowInputs(path.steps);
    } else if (action.kind === 'repeat') assertLinuxWorkflowInputs(action.body);
    if (step.failureHandler) assertLinuxWorkflowInputs(step.failureHandler);
  }
}

/** This recording format does not retain recognizer settings or unanchored input. */
export function exactLinuxRecordedAction(step: TraceStep): AgentAction {
  const { action } = step;
  if (step.status !== 'success' || step.hostAction !== undefined || step.toolResult !== undefined) {
    throw unreconstructable(step, '录制步骤未验证成功，或涉及窗口外操作');
  }
  const expectedPost = action.until;
  if (
    expectedPost === undefined ||
    expectedPost.length === 0 ||
    step.assertionResults.length !== expectedPost.length ||
    step.assertionResults.some(
      (result, index) =>
        !result.passed || result.index !== index || result.kind !== expectedPost[index]?.kind,
    )
  ) {
    throw unreconstructable(step, '缺少通过的原始后置断言记录');
  }
  const common = { expectedPost, sideEffect: action.sideEffect, reason: `录制动作 ${step.seq}` };
  const { durationMs, target, to, axis, steps, button, count, keys } = action;
  if (keys !== undefined && unsupportedKeys(keys)) {
    throw unreconstructable(step, '原始按键过多或包含不支持的控制字符');
  }
  const bounded = durationMs !== undefined && durationMs >= 20 && durationMs <= 5000;
  const wheel = axis !== undefined || steps !== undefined;
  const pointer =
    target !== undefined ||
    to !== undefined ||
    button !== undefined ||
    count !== undefined ||
    wheel;
  switch (action.kind) {
    case 'tap':
      if (
        button !== undefined &&
        count !== undefined &&
        to === undefined &&
        keys === undefined &&
        !wheel &&
        durationMs === undefined
      ) {
        return { kind: 'tap', ...common, target: exactPoint(step, target), button, count };
      }
      break;
    case 'drag':
      if (button !== undefined && bounded && count === undefined && keys === undefined && !wheel) {
        return {
          kind: 'drag',
          ...common,
          from: exactPoint(step, target),
          to: exactPoint(step, to),
          button,
          durationMs,
        };
      }
      break;
    case 'wheel':
      if (
        axis !== undefined &&
        steps !== undefined &&
        steps !== 0 &&
        to === undefined &&
        button === undefined &&
        count === undefined &&
        keys === undefined &&
        durationMs === undefined
      ) {
        return { kind: 'wheel', ...common, at: { target: exactPoint(step, target), axis, steps } };
      }
      break;
    case 'key':
      if (!pointer && durationMs === undefined && keys?.length === 1)
        return { kind: 'key', ...common, keys };
      break;
    case 'chord':
      if (
        !pointer &&
        durationMs === undefined &&
        keys !== undefined &&
        keys.length >= 2 &&
        new Set(keys).size === keys.length
      ) {
        return { kind: 'chord', ...common, keys };
      }
      break;
    case 'hold': {
      const key = keys?.[0];
      if (!pointer && key !== undefined && keys?.length === 1 && bounded) {
        return { kind: 'hold', ...common, key, durationMs };
      }
      break;
    }
  }
  throw unreconstructable(step, '录制动作不受支持，或原始按键、坐标、次数、方向或时长缺失/矛盾');
}

/** Preflight the entire recording before the caller can request any effects. */
export function linuxTraceReplay(trace: LinuxRecording): ReplaySource {
  const actions = trace.steps.map(exactLinuxRecordedAction);
  actions.push({
    kind: 'done',
    sideEffect: 'readOnly',
    expectedPost: [],
    reason: '录制结束，核验目标断言',
  });
  let next = 0;
  return {
    async next() {
      const action = actions[next++];
      return action === undefined ? undefined : { action, source: 'workflow' };
    },
  };
}

/** 顺序回放一条 Trace 的动作；模型调用恒为 0。 */
export class TraceReplaySource implements ReplaySource {
  private index = 0;
  private skip: number;
  private readonly steps: readonly TraceStep[];
  private readonly source: TraceDecisionSource;

  constructor(steps: readonly TraceStep[], source: TraceDecisionSource, skip = 0) {
    this.steps = steps;
    this.source = source;
    this.skip = Math.max(0, skip);
  }

  async next(_args: {
    runId: string;
    stepId: string;
    stepIndex: number;
    request: RunRequest;
  }): Promise<ReplayDecision | undefined> {
    while (this.index < this.steps.length) {
      const step = this.steps[this.index];
      this.index += 1;
      if (step === undefined) return undefined;
      // 被中断/跳过的步骤没有可作为动作回放的结果，继续下一条。
      if (step.status === 'interrupted' || step.status === 'skipped') continue;
      // 恢复：已应用的动作不再发第二次（TRD §4.6）。
      if (this.skip > 0) {
        this.skip -= 1;
        continue;
      }
      return { action: actionFromTraceStep(step), source: this.source };
    }
    return undefined;
  }
}

/**
 * Read a replay journal: either the JSONL trace written by `FileTraceSink`
 * (`{type:'step', seq, step}` per line) or a whole `Trace` document.
 */
export async function readTraceSteps(filePath: string): Promise<TraceStep[]> {
  const absolute = path.resolve(filePath);
  let text: string;
  try {
    text = await readFile(absolute, 'utf8');
  } catch (cause) {
    throw new CapyAgentError(ERROR.TRACE_INSUFFICIENT, `cannot read trace ${absolute}`, { cause });
  }
  if (text.trimStart().startsWith('{')) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // JSONL: the whole file is not one JSON document; read it line by line.
      raw = undefined;
    }
    if (raw !== undefined) {
      const parsed = traceSchema.safeParse(raw);
      if (parsed.success) {
        if (
          parsed.data.targetExecutable !== undefined ||
          (parsed.data.env && 'platform' in parsed.data.env && parsed.data.env.platform === 'linux')
        )
          throw new CapyAgentError(
            ERROR.ENVIRONMENT_UNSUPPORTED,
            'Linux Trace 必须通过 chat /rerun 绑定原目标、平台和入口断言',
          );
        return parsed.data.steps;
      }
    }
  }
  return readTrace(absolute);
}
