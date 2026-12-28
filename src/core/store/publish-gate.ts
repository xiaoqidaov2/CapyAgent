import type {
  ReviewBadge,
  ValidationSummary,
  WorkflowCandidate,
} from '../../contracts/candidate.js';
import type { CandidateRecord } from '../../contracts/candidate-record.js';
import { ERROR } from '../../contracts/errors.js';
import type { PublishBlocker } from '../../contracts/ipc.js';
import type { Workflow, WorkflowStep } from '../../contracts/workflow.js';

/**
 * 发布门（TRD §5.7、§7.5.2、§8.9、§8.9A）。
 *
 * 只覆盖契约里能直接判定的项：
 *  - 断言齐全：每个 click/key 步骤都有后置断言，候选至少有一条断言；
 *  - 验证通过：`validation.status='passed'`、`runs ≥ 3`、`passRate === 1`，且逐次复跑
 *    证据 `attempts.length ≥ runs`（执行器写入；手填数字不打开此门）；
 *  - 无危险步骤：`dangerous` 步骤必须在审查时逐项确认；
 *  - 审查通过：状态必须是 `ready_for_review`（或已发布的重放）；
 *  - 无注入/内存读取 API：工作流所有字符串字段不得引用进程注入与内存读取接口；
 *  - 迁移只读、已拒绝、编译拒绝、验证失败。
 *
 * 这些规则只读 Candidate 契约字段，审查记录把 `review.acknowledgedDangerousStepIds`
 * 传进来，未传即视为未确认（默认拒绝）。
 */

/** 发布前最少回放次数（docs/SKILL.md「回放 ≥3 次」；TRD §5.7 将数字交给发布门）。 */
export const MIN_PUBLISH_VALIDATION_RUNS = 3;

/**
 * 机器验证是否足以打开发布门：执行器写出的逐次证据必须齐全，且全部通过。
 * 手填的 `runs/passRate`（旧 CLI `review --runs --pass-rate`）没有 `status` 与
 * `attempts`，在这里一律视为未验证。
 */
export function validationIsMachinePassing(validation: ValidationSummary | undefined): boolean {
  return (
    validation !== undefined &&
    validation.status === 'passed' &&
    validation.runs >= MIN_PUBLISH_VALIDATION_RUNS &&
    validation.passRate === 1 &&
    (validation.attempts?.length ?? 0) >= validation.runs &&
    (validation.attempts ?? []).every(
      (attempt) => attempt.outcome === 'passed' && attempt.modelCalls === 0,
    )
  );
}

export type PublishGateContext = {
  /** 审查记录中的逐项确认；缺省表示尚未确认任何危险步骤。 */
  readonly acknowledgedDangerousStepIds?: readonly string[];
  /** Human reviewer/approver exact revision confirmation. */
  readonly reviewerId?: string;
};

/** 进程注入/内存读取接口的禁用词；命中任一即拒绝发布（PRD §9.4、TRD §5.7）。 */
const FORBIDDEN_API_TOKENS: readonly string[] = [
  'readprocessmemory',
  'writeprocessmemory',
  'openprocess',
  'virtualallocex',
  'createremotethread',
  'setwindowshookex',
  'ptrace',
  'injectdll',
  'loadlibrary',
  'process_injection',
  'dll_injection',
  'code_injection',
];

type StepVisit = {
  readonly step: WorkflowStep;
  readonly path: string;
};

/** 深度优先遍历步骤树（branch cases、repeat body、failureHandler）。 */
export function walkWorkflowSteps(workflow: Workflow): StepVisit[] {
  const out: StepVisit[] = [];
  const visit = (steps: readonly WorkflowStep[], base: string): void => {
    for (const [index, step] of steps.entries()) {
      const path = `${base}/${index}`;
      out.push({ step, path });
      const action = step.action;
      if (action.kind === 'branch') {
        for (const branchCase of action.cases) {
          visit(branchCase.steps, `${path}/action/cases/${branchCase.caseId}`);
        }
      } else if (action.kind === 'repeat') {
        visit(action.body, `${path}/action/body`);
      }
      if (step.failureHandler !== undefined) {
        visit(step.failureHandler, `${path}/failureHandler`);
      }
    }
  };
  visit(workflow.steps, '/steps');
  return out;
}

function assertionCount(workflow: Workflow, steps: readonly StepVisit[]): number {
  let count = workflow.entryAssertions.length + workflow.goalAssertions.length;
  for (const { step } of steps) {
    count += step.preconditions.length + step.postconditions.length;
  }
  return count;
}

function unsafeToken(value: string): string | undefined {
  const lowered = value.toLowerCase();
  return FORBIDDEN_API_TOKENS.find((token) => lowered.includes(token));
}

function findUnsafeReference(
  value: unknown,
  path: string,
): { path: string; token: string } | undefined {
  if (typeof value === 'string') {
    const token = unsafeToken(value);
    return token === undefined ? undefined : { path, token };
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const hit = findUnsafeReference(item, `${path}/${index}`);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      const token = unsafeToken(key);
      if (token !== undefined) return { path: `${path}/${key}`, token };
      const hit = findUnsafeReference(item, `${path}/${key}`);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/**
 * 发布门。`candidate` 是任意状态下的 Workflow Candidate；调用方在审查推进后用同一
 * 函数重算阻塞项，因此保存时的 draft 阻塞项会随着审查/验证消失。
 */
type WorkflowGateCandidate = Omit<WorkflowCandidate, 'candidateType'> & {
  readonly candidateType: string;
};

export function publishBlockersFor(
  candidate: WorkflowGateCandidate,
  context: PublishGateContext = {},
): PublishBlocker[] {
  const blockers: PublishBlocker[] = [];
  const badges: readonly ReviewBadge[] = candidate.badges;

  if (candidate.origin === 'migration' || badges.includes('migration_read_only')) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'migration_read_only',
      message: 'migration candidates are read-only and cannot be published',
    });
  }
  if (candidate.status === 'rejected') {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'candidate_rejected',
      message: 'a rejected candidate cannot be published',
    });
  } else if (candidate.status === 'disabled' || candidate.status === 'rolledBack') {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'candidate_disabled',
      message: `candidate is ${candidate.status}; disabled or rolled-back candidates cannot be published`,
    });
  } else if (
    candidate.status !== 'ready_for_review' &&
    candidate.status !== 'approved' &&
    candidate.status !== 'published'
  ) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'review_required',
      message: `candidate is ${candidate.status}; only a reviewed candidate can be published`,
    });
  }
  if (candidate.compileReport?.rejection !== undefined) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: candidate.compileReport.rejection.detail,
      message: `compile rejected the candidate: ${candidate.compileReport.rejection.code}/${candidate.compileReport.rejection.detail}`,
    });
  }

  const steps = walkWorkflowSteps(candidate.proposed);
  if (assertionCount(candidate.proposed, steps) === 0) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'assertions_missing',
      message: 'a publishable candidate needs at least one assertion',
    });
  }
  for (const { step, path } of steps) {
    if (
      (step.action.kind === 'click' || step.action.kind === 'key') &&
      step.postconditions.length === 0
    ) {
      blockers.push({
        code: ERROR.CANDIDATE_INVALID,
        detail: 'assertions_missing',
        message: `step ${path} (${step.stepId}) is ${step.action.kind} without a postcondition`,
      });
    }
  }

  const validation = candidate.validation;
  if (validation === undefined) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'validation_missing',
      message: 'candidate has no replay validation; run the validation executor first',
    });
  } else if (validation.status === 'cancelled') {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'validation_cancelled',
      message: 'validation was cancelled before all replays finished',
    });
  } else if (validation.status === 'timeout') {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'validation_timeout',
      message: `validation timed out after ${validation.runs} replay(s)`,
    });
  } else if (validation.status === 'failed' || validation.passRate < 1) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'validation_failed',
      message: `validation pass rate is ${validation.passRate}, expected 1.0`,
    });
  } else if (!validationIsMachinePassing(validation)) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: validation.status === undefined ? 'validation_unverified' : 'validation_incomplete',
      message:
        validation.status === undefined
          ? 'validation has no per-run replay evidence; manual run counts cannot open the publish gate'
          : `validation has ${validation.runs} replay(s) with ${validation.attempts?.length ?? 0} evidence record(s); ${MIN_PUBLISH_VALIDATION_RUNS} complete replays are required`,
    });
  }

  const acknowledged = new Set(context.acknowledgedDangerousStepIds ?? []);
  for (const { step, path } of steps) {
    if (step.sideEffect !== 'dangerous') continue;
    if (acknowledged.has(step.stepId)) continue;
    blockers.push({
      code: ERROR.AUTHORIZATION_REQUIRED,
      detail: 'dangerous_step_unconfirmed',
      message: `step ${path} (${step.stepId}) is dangerous and was not acknowledged in review`,
    });
  }

  const unsafe = findUnsafeReference(candidate.proposed, '');
  if (unsafe !== undefined) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'unsafe_capability',
      message: `workflow references a forbidden process-injection/memory-read API at ${unsafe.path}`,
    });
  }
  return blockers;
}

/**
 * Publish gate for Skill candidates (T23/T24). Skill packages are advisory
 * read-only text; they still need trace evidence, a measured validation and
 * an explicit human approval of the exact revision and hash.
 */
export function publishBlockersForSkill(
  record: CandidateRecord,
  context: PublishGateContext = {},
): PublishBlocker[] {
  const blockers: PublishBlocker[] = [];
  if (record.status === 'rejected') {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'candidate_rejected',
      message: 'a rejected skill candidate cannot be published',
    });
  } else if (record.status === 'disabled' || record.status === 'rolledBack') {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'candidate_disabled',
      message: `skill candidate is ${record.status} and cannot be published`,
    });
  } else if (
    record.status !== 'approved' &&
    record.status !== 'ready_for_review' &&
    record.status !== 'published'
  ) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'review_required',
      message: `skill candidate is ${record.status}; review and human approval are required`,
    });
  }
  if ((record.sourceRunIds?.length ?? 0) === 0 && (record.evidenceRefs?.length ?? 0) === 0) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'evidence_ref_missing',
      message: 'a skill candidate needs trace evidence (sourceRunIds or evidenceRefs)',
    });
  }
  if (record.manifest === undefined || record.body === undefined) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'skill_package_missing',
      message: 'a skill candidate needs both manifest.json and SKILL.md',
    });
  }
  if (
    record.review?.decision !== 'approved' ||
    (context.reviewerId !== undefined && record.review.reviewerId !== context.reviewerId)
  ) {
    blockers.push({
      code: ERROR.AUTHORIZATION_REQUIRED,
      detail: 'human_approval_required',
      message: 'only a human reviewer can approve the exact skill revision hash',
    });
  }
  const validation = record.validation;
  if (validation === undefined) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'validation_missing',
      message: 'skill candidate has no measured validation; evaluate it before publishing',
    });
  } else if (validation.status === 'failed' || validation.passRate < 1) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'validation_failed',
      message: `skill validation pass rate is ${validation.passRate}, expected 1.0`,
    });
  } else if (!validationIsMachinePassing(validation)) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'validation_unverified',
      message: 'skill validation needs complete per-pair evidence with zero model calls',
    });
  }
  const canary = record.canary as
    | { readonly canaryAllowed?: boolean; readonly reason?: string }
    | undefined;
  if (canary !== undefined && canary.canaryAllowed === false) {
    blockers.push({
      code: ERROR.CANDIDATE_INVALID,
      detail: 'canary_insufficient',
      message: `skill canary gate is not satisfied: ${canary.reason ?? 'insufficient paired evidence'}`,
    });
  }
  return blockers;
}

/** Gate dispatch by candidate kind; the review routes use only this. */
export function publishBlockersForRecord(
  record: CandidateRecord,
  context: PublishGateContext = {},
): PublishBlocker[] {
  if (record.candidateType === 'skill' || record.kind === 'skill') {
    return publishBlockersForSkill(record, context);
  }
  return publishBlockersFor(record, {
    ...context,
    acknowledgedDangerousStepIds:
      context.acknowledgedDangerousStepIds ?? record.review?.acknowledgedDangerousStepIds ?? [],
  });
}
