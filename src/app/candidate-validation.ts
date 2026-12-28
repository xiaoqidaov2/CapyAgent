import type {
  ValidationAttempt,
  ValidationOutcome,
  ValidationSummary,
} from '../contracts/candidate.js';
import type { CandidateRecord } from '../contracts/candidate-record.js';
import type { TerminalState } from '../contracts/common.js';
import { CapyAgentError, ERROR, type ErrorCode } from '../contracts/errors.js';
import type { Workflow, WorkflowRef } from '../contracts/workflow.js';
import { workflowSchema } from '../contracts/workflow.js';
import { canonicalJson, sha256Hex } from '../core/compiler/canonical.js';
import { MIN_PUBLISH_VALIDATION_RUNS } from '../core/store/publish-gate.js';

/**
 * 发布前验证执行器（Issue #107）。
 *
 * 候选发布前必须由系统跑 `runs`（默认 3）次 Workflow 复跑：每次都走
 * `runWorkflowReplay`（`mode=rerun`、`modelCalls=0`），逐次记录结果、Trace、时间
 * 与错误。任一次失败 `passRate<1`；取消落到 `cancelled`。
 * 执行器只写候选记录的 `validation` 字段，不覆盖候选内容，也不写已发布资产。
 *
 * 本模块留在应用层：它只依赖 core 与 contracts，设备/执行体由调用方注入。
 */

export type CandidateValidationRunInput = {
  readonly candidate: CandidateRecord;
  readonly workflow: Workflow;
  readonly workflowRef: WorkflowRef;
  readonly attempt: number;
  readonly runId: string;
  readonly signal: AbortSignal;
};

export type CandidateValidationRunResult = {
  readonly terminal: TerminalState;
  readonly modelCalls: number;
  readonly steps: number;
  readonly tracePath?: string;
  readonly errorCode?: ErrorCode;
  readonly reason?: string;
};

export type CandidateValidationDeps = {
  readonly candidates: {
    get(candidateId: string): Promise<CandidateRecord>;
    recordValidation(
      candidateId: string,
      validation: ValidationSummary,
      input: { readonly actor: string; readonly at?: string },
    ): Promise<CandidateRecord>;
  };
  readonly clock: { now(): number };
  /** 执行一次复跑；实现负责在 `signal` 中止时尽快停下。 */
  readonly runAttempt: (
    input: CandidateValidationRunInput,
  ) => Promise<CandidateValidationRunResult>;
  /** 外部取消（GUI 关闭/取消按钮）。 */
  readonly signal?: AbortSignal;
  readonly runs?: number;
};

export type CandidateValidationReport = {
  readonly candidateId: string;
  readonly status: ValidationOutcome;
  readonly runs: number;
  readonly passRate: number;
  readonly performedAt: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly attempts: readonly ValidationAttempt[];
};

function waitAbortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('validation cancelled'));
  }
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = (): void => reject(new Error('validation cancelled'));
  signal.addEventListener('abort', onAbort, { once: true });
  work.then(
    (value) => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    },
    (error: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    },
  );
  return promise;
}

/** 复跑标识：可做目录名，且同一候选的多次验证不会互相覆盖 Trace。 */
export function validationRunId(candidateId: string, attempt: number, nowMs: number): string {
  const safe = candidateId.replaceAll(/[^A-Za-z0-9_-]/g, '_').slice(-40);
  return `val_${safe}_${attempt}_${nowMs.toString(36)}`;
}

function errorParts(error: unknown): {
  errorCode?: ErrorCode;
  detail?: string;
  message: string;
} {
  if (error instanceof CapyAgentError) {
    return {
      errorCode: error.code,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
      message: error.message,
    };
  }
  return { message: error instanceof Error ? error.message : String(error) };
}

function attemptOutcome(result: CandidateValidationRunResult, aborted: boolean): ValidationOutcome {
  if (aborted) return 'cancelled';
  return result.terminal === 'Done' && result.modelCalls === 0 ? 'passed' : 'failed';
}

/**
 * 连续跑至少 `runs` 次复跑并写候选记录的验证字段。
 *
 * - 某次失败不中断剩余复跑，全部结束再算 `passRate`；取消立即停止。
 * - `Done` 且 `modelCalls=0` 才算通过；复跑执行体本身也不允许调用模型。
 * - 候选没有可用 Workflow 时抛 `validation_no_workflow`，不伪造验证结果。
 */
export async function validateCandidate(
  candidateId: string,
  deps: CandidateValidationDeps,
): Promise<CandidateValidationReport> {
  let record: CandidateRecord;
  try {
    record = await deps.candidates.get(candidateId);
  } catch (error) {
    if (error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND) {
      throw new CapyAgentError(
        ERROR.CANDIDATE_INVALID,
        `候选 ${candidateId} 没有可复跑的 Workflow 记录`,
        { detail: 'validation_no_workflow' },
      );
    }
    throw error;
  }
  if (record.candidateType !== 'workflow') {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `候选 ${candidateId} 不是 Workflow，无法复跑验证`,
      { detail: 'validation_no_workflow' },
    );
  }
  const parsedWorkflow = workflowSchema.safeParse(record.proposed);
  if (!parsedWorkflow.success) {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `候选 ${candidateId} 的 Workflow 不符合契约，无法复跑验证`,
      { detail: 'validation_no_workflow' },
    );
  }
  const workflow = parsedWorkflow.data;
  const workflowRef: WorkflowRef = {
    id: workflow.id,
    version: workflow.version,
    contentHash: sha256Hex(canonicalJson(workflow)),
  };

  const runs = Math.max(1, deps.runs ?? MIN_PUBLISH_VALIDATION_RUNS);
  const startedMs = deps.clock.now();
  const startedIso = new Date(startedMs).toISOString();
  const signal = deps.signal ?? new AbortController().signal;
  const attempts: ValidationAttempt[] = [];
  let result: ValidationOutcome = 'passed';
  let stopped = false;

  for (let attempt = 1; attempt <= runs; attempt += 1) {
    if (signal.aborted) {
      result = 'cancelled';
      stopped = true;
      break;
    }
    const attemptStartedMs = deps.clock.now();
    const runId = validationRunId(candidateId, attempt, attemptStartedMs);
    const work = deps.runAttempt({
      candidate: record,
      workflow,
      workflowRef,
      attempt,
      runId,
      signal,
    });
    // 执行体可能忽略 signal：保证被放弃的 Promise 不会变成未处理拒绝。
    void work.catch(() => undefined);

    let outcome: ValidationOutcome;
    let terminal: TerminalState | undefined;
    let modelCalls = 0;
    let steps = 0;
    let tracePath: string | undefined;
    let errorCode: ErrorCode | undefined;
    let detail: string | undefined;
    try {
      const run = await waitAbortable(work, signal);
      terminal = run.terminal;
      modelCalls = run.modelCalls;
      steps = run.steps;
      tracePath = run.tracePath;
      errorCode = run.errorCode;
      outcome = attemptOutcome(run, signal.aborted);
      if (outcome === 'failed') {
        detail = run.reason ?? `terminal=${run.terminal}`;
      }
    } catch (error) {
      const aborted = signal.aborted;
      outcome = aborted ? 'cancelled' : 'failed';
      const parts = errorParts(error);
      errorCode = parts.errorCode;
      detail = parts.detail ?? parts.message;
    }

    attempts.push({
      attempt,
      runId,
      startedAt: new Date(attemptStartedMs).toISOString(),
      finishedAt: new Date(deps.clock.now()).toISOString(),
      outcome,
      ...(terminal === undefined ? {} : { terminal }),
      modelCalls,
      steps,
      ...(tracePath === undefined ? {} : { tracePath }),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(detail === undefined ? {} : { detail }),
    });

    if (outcome === 'cancelled') {
      result = 'cancelled';
      stopped = true;
      break;
    }
    if (outcome === 'failed') result = 'failed';
  }

  const passed = attempts.filter((attempt) => attempt.outcome === 'passed').length;
  const passRate = attempts.length === 0 ? 0 : passed / attempts.length;
  if (attempts.length < runs && !stopped && result !== 'failed') result = 'failed';
  const finishedIso = new Date(deps.clock.now()).toISOString();

  if (attempts.length > 0) {
    const summary: ValidationSummary = {
      runs: attempts.length,
      passRate,
      performedAt: startedIso,
      status: result,
      attempts,
    };
    await deps.candidates.recordValidation(candidateId, summary, {
      actor: 'system:validation',
      at: finishedIso,
    });
  }

  return {
    candidateId,
    status: result,
    runs: attempts.length,
    passRate,
    performedAt: startedIso,
    startedAt: startedIso,
    finishedAt: finishedIso,
    attempts,
  };
}
