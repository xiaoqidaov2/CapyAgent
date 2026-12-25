import type { SideEffectLevel } from '../../contracts/common.js';
import type { DevicePort, Frame } from '../../contracts/device.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { GameProfileRef } from '../../contracts/game.js';
import type { AgentAction, ModelPort } from '../../contracts/model.js';
import type { RunRequest } from '../../contracts/run.js';
import { runRequestSchema } from '../../contracts/run.js';
import type {
  ParamDefinition,
  ParamValues,
  Workflow,
  WorkflowRef,
} from '../../contracts/workflow.js';
import type {
  LoopDependencies,
  LoopResult,
  LoopRunOptions,
  ObservationPort,
  ObservationRead,
} from '../loop/loop.js';
import { runLoop } from '../loop/loop.js';
import type { LoopPorts } from '../loop/ports.js';
import { type AnchorResolver, type WorkflowReplayReport, WorkflowReplaySource } from './replay.js';

/**
 * Workflow rerun runtime (TRD §4.2, §5.1–§5.3, §8.9A; LY-07).
 *
 * Wires a published Workflow to the Agent Loop through `ReplaySource`, so a rerun
 * travels the same seven-step round, the same five guard checks, the same
 * verification and the same Trace as an exploration — with zero model calls.
 *
 * The run request is built here rather than accepted from the caller: a rerun's
 * goal assertions are the Workflow's own `goalAssertions`, and its
 * progress fields and no-progress window come from the Workflow. That removes the
 * one mismatch that would let a rerun report `Done` on evidence it never
 * established.
 */

/**
 * `taskGoalType` used for every rerun request. Skill selection reads the same
 * goal the loop will see, so the constant lives next to the request builder.
 */
export const RERUN_TASK_GOAL_TYPE = 'workflow_rerun';

/** Rerun parameters (TRD §5.3); `workflowRef` pins the exact published version. */
export type WorkflowRerunInput = {
  workflow: Workflow;
  workflowRef: WorkflowRef;
  sessionId: string;
  windowBindingId: string;
  gameProfileRef: GameProfileRef;
  params?: ParamValues;
  authorizationRefs?: string[];
};

export type WorkflowReplayDeps = {
  ports: LoopPorts;
  device: DevicePort;
  observer: ObservationPort;
  /** Called on every input action; defaults to the action kind's floor. */
  resolveSideEffect?: (action: AgentAction) => SideEffectLevel;
  resolver?: AnchorResolver;
  resolveVisualAnchor?: LoopDependencies['resolveVisualAnchor'];
  foregroundLeaseId?: LoopDependencies['foregroundLeaseId'];
  /** Shared execution plane: bindings and leases still gate every replay step (T11). */
  context?: LoopDependencies['context'];
  /** Host port needed only if a replay ever reaches a host action. */
  host?: LoopDependencies['host'];
  /** Shared attempt ledger and cross-plane facade from composeRun. */
  ledger?: LoopDependencies['ledger'];
  crossPlane?: LoopDependencies['crossPlane'];
  attachWindow?: LoopDependencies['attachWindow'];
};

export type WorkflowReplayRunOptions = Omit<LoopRunOptions, 'signal'> & {
  signal: AbortSignal;
  /** Rounds already committed by the checkpoint; their actions are not replayed. */
  skipActions?: number;
};

/**
 * Deterministic replay handoff after a run stops. It never claims that a
 * failed action had no effect: only postcondition-verified steps form the
 * prefix, and redoing the prefix from scratch is always forbidden.
 */
export type WorkflowReplayGate =
  | {
      readonly kind: 'done';
      readonly verifiedStepIds: readonly string[];
      readonly redoPrefix: false;
    }
  | {
      readonly kind: 'react_resume';
      readonly verifiedStepIds: readonly string[];
      readonly firstUnappliedStepId?: string;
      readonly reason: string;
      readonly redoPrefix: false;
    }
  | {
      readonly kind: 'stop';
      readonly verifiedStepIds: readonly string[];
      readonly failedStepId?: string;
      readonly reason: string;
      readonly redoPrefix: false;
    };

export type WorkflowReplayResult = {
  run: LoopResult;
  request: RunRequest;
  replay: WorkflowReplayReport;
  gate: WorkflowReplayGate;
};

function replayGateOf(run: LoopResult, report: WorkflowReplayReport): WorkflowReplayGate {
  const verifiedStepIds = [...report.verifiedStepIds];
  if (run.terminal === 'Done') {
    return { kind: 'done', verifiedStepIds, redoPrefix: false };
  }
  const lastFailure = report.failures.at(-1);
  if (lastFailure !== undefined) {
    if (lastFailure.stage === 'precondition') {
      return {
        kind: 'react_resume',
        verifiedStepIds,
        firstUnappliedStepId: lastFailure.stepId,
        reason: `replay stopped before dispatching ${lastFailure.stepId}; the verified prefix is intact and ReAct may continue from the known state`,
        redoPrefix: false,
      };
    }
    return {
      kind: 'stop',
      verifiedStepIds,
      failedStepId: lastFailure.stepId,
      reason: `replay stopped after ${lastFailure.stepId} failed its postcondition; the effect state is unknown, so stop without retrying or redoing the prefix`,
      redoPrefix: false,
    };
  }
  const reason = run.reason ?? 'replay did not complete';
  const workflowAssertionFailure = run.errorCode === ERROR.WORKFLOW_ASSERTION_FAILED;
  if (workflowAssertionFailure && /no progress/i.test(reason)) {
    return {
      kind: 'react_resume',
      verifiedStepIds,
      reason: `replay detected no progress after ${String(verifiedStepIds.length)} verified step(s); resume ReAct from the known state with a different strategy`,
      redoPrefix: false,
    };
  }
  if (
    workflowAssertionFailure &&
    /(?:goal assertions|goal_not_verified|finished without reaching)/i.test(reason)
  ) {
    return {
      kind: 'react_resume',
      verifiedStepIds,
      reason:
        'replay reached the end of its verified prefix without meeting the goal; resume ReAct from the known state',
      redoPrefix: false,
    };
  }
  if (workflowAssertionFailure && /(?:precondition|branch)/i.test(reason)) {
    return {
      kind: 'react_resume',
      verifiedStepIds,
      reason:
        'replay stopped before dispatching on a changed precondition; resume ReAct from the verified prefix',
      redoPrefix: false,
    };
  }
  return {
    kind: 'stop',
    verifiedStepIds,
    reason: `replay stopped (${run.errorCode ?? 'unknown'}): ${reason}; keep the verified prefix and never restart from scratch`,
    redoPrefix: false,
  };
}

/**
 * A `ModelPort` that must never be reached. A rerun is deterministic, so any
 * call here is a runtime defect and is reported as one instead of silently
 * spending a model request.
 */
export function forbiddenModel(profileId: string): ModelPort {
  const reject = (): Promise<never> =>
    Promise.reject(
      new CapyAgentError(ERROR.MODEL_REQUEST_FAILED, 'a rerun must never call a model'),
    );
  return {
    profile: {
      id: profileId,
      endpointId: 'rerun',
      modelId: 'rerun',
      credentialRef: 'none',
      capabilities: {
        imageInput: false,
        structuredOutput: 'text_only',
        portableSchema: false,
        contextWindowTokens: 1,
        maxOutputTokens: 1,
        streaming: false,
      },
    },
    act: reject,
    summarize: reject,
  };
}

function matchesParamType(definition: ParamDefinition, value: string | number | boolean): boolean {
  const range = definition.range;
  const inRange = (numeric: number): boolean =>
    (range?.min === undefined || numeric >= range.min) &&
    (range?.max === undefined || numeric <= range.max);
  switch (definition.type) {
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && inRange(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'enum':
      return typeof value === 'string' && (definition.enumValues ?? []).includes(value);
    case 'duration':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && inRange(value);
  }
}

/**
 * Run-start parameter check (TRD §5.3): explicit values win over defaults, a
 * missing required parameter or a wrong type stops the run before any input.
 */
export function resolveParams(
  definitions: readonly ParamDefinition[],
  provided: ParamValues,
): ParamValues {
  const declared = new Map(definitions.map((definition) => [definition.key, definition]));
  for (const key of Object.keys(provided)) {
    if (!declared.has(key)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `undeclared parameter: ${key}`);
    }
  }
  const resolved: ParamValues = {};
  for (const definition of definitions) {
    const explicit = provided[definition.key];
    const value = explicit ?? definition.default;
    if (value === undefined) {
      if (definition.required) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `missing required parameter: ${definition.key}`,
        );
      }
      continue;
    }
    if (!matchesParamType(definition, value)) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `parameter ${definition.key} does not match type ${definition.type}`,
      );
    }
    resolved[definition.key] = value;
  }
  return resolved;
}

/**
 * Builds and validates the rerun request. `mode: 'rerun'` plus the Workflow's own
 * goal assertions are the two facts the run's evidence rests on, so neither is
 * taken from the caller.
 */
export function buildRerunRequest(input: WorkflowRerunInput): RunRequest {
  if (input.workflowRef.id !== input.workflow.id) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `workflowRef ${input.workflowRef.id} does not match workflow ${input.workflow.id}`,
    );
  }
  if (input.workflowRef.version !== input.workflow.version) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `workflowRef version ${input.workflowRef.version} does not match workflow ${input.workflow.version}`,
    );
  }
  const parsed = runRequestSchema.safeParse({
    schemaVersion: 1,
    sessionId: input.sessionId,
    mode: 'rerun',
    goal: { text: input.workflow.name, taskGoalType: RERUN_TASK_GOAL_TYPE },
    workflowRef: input.workflowRef,
    gameProfileRef: input.gameProfileRef,
    windowBindingId: input.windowBindingId,
    params: resolveParams(input.workflow.params, input.params ?? {}),
    goalAssertions: input.workflow.goalAssertions,
    authorizationRefs: input.authorizationRefs ?? [],
  });
  if (!parsed.success) {
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, 'rerun request is invalid', {
      detail: parsed.error.issues.map((issue) => issue.message).join('; '),
    });
  }
  return parsed.data;
}

/**
 * Runs one published Workflow end to end through `runLoop`.
 *
 * `terminal === 'Done'` is the loop's goal-assertion verdict, evaluated on the
 * frame captured after the last action; the planner never reports success itself.
 */
export async function runWorkflowReplay(
  deps: WorkflowReplayDeps,
  input: WorkflowRerunInput,
  options: WorkflowReplayRunOptions,
): Promise<WorkflowReplayResult> {
  const request = buildRerunRequest(input);
  const signal = options.signal;

  // The replay source evaluates pre/postconditions against the frame the run
  // just observed, so the frame is captured on the way into the observation
  // layer — no extra screenshot, no clock read.
  let latestFrame: Frame | undefined;
  const observer: ObservationPort = {
    read: async (args): Promise<ObservationRead> => {
      latestFrame = args.frame;
      return deps.observer.read(args);
    },
  };

  const replay = new WorkflowReplaySource({
    workflow: input.workflow,
    request,
    assertions: deps.ports.assertions,
    frame: () => latestFrame,
    signal,
    strictReplay: options.strictReplay === true,
    ...(options.assertionTimeoutMs === undefined
      ? {}
      : { assertionTimeoutMs: options.assertionTimeoutMs }),
    ...(options.skipActions === undefined ? {} : { skipActions: options.skipActions }),
    ...(deps.resolver === undefined ? {} : { resolver: deps.resolver }),
  });

  const loopDeps: LoopDependencies = {
    ports: deps.ports,
    model: forbiddenModel(request.modelProfileId ?? 'rerun'),
    device: deps.device,
    observer,
    replay,
    ...(deps.resolveSideEffect === undefined ? {} : { resolveSideEffect: deps.resolveSideEffect }),
    ...(deps.resolveVisualAnchor === undefined
      ? {}
      : { resolveVisualAnchor: deps.resolveVisualAnchor }),
    ...(deps.foregroundLeaseId === undefined ? {} : { foregroundLeaseId: deps.foregroundLeaseId }),
    ...(deps.context === undefined ? {} : { context: deps.context }),
    ...(deps.host === undefined ? {} : { host: deps.host }),
    ...(deps.ledger === undefined ? {} : { ledger: deps.ledger }),
    ...(deps.crossPlane === undefined ? {} : { crossPlane: deps.crossPlane }),
    ...(deps.attachWindow === undefined ? {} : { attachWindow: deps.attachWindow }),
  };

  const run = await runLoop(loopDeps, request, {
    ...options,
    progressFields: input.workflow.progressFields,
    noProgressWindowSteps: input.workflow.noProgressWindowSteps,
  });

  if (run.modelCalls !== 0) {
    throw new CapyAgentError(
      ERROR.MODEL_REQUEST_FAILED,
      `rerun called a model ${run.modelCalls} time(s); the run's evidence is invalid`,
    );
  }

  return { run, request, replay: replay.report, gate: replayGateOf(run, replay.report) };
}
