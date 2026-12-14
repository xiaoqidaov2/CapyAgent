import type { ProgressSubReason, RejectionCode } from '../../contracts/candidate.js';
import { rejectionCodeSchema } from '../../contracts/candidate.js';
import { ERROR_DETAILS, isRegisteredDetail } from '../../contracts/errors.js';

/**
 * 编译拒绝（TRD §5.6 拒绝码全表、§3.14 detail 登记）。
 *
 * 规则：顶层码只用 `candidate.ts` 的 5 个拒绝码；**参与控制流**的 detail 必须已在
 * `errors.ts` 登记（迁移、降级、终止、重试都按 detail 分支），未登记的 detail 只能
 * 作为诊断展示，`controlFlow=false`。两者都不允许现编：未知 detail 直接抛错。
 */

export type Rejection = {
  readonly code: RejectionCode;
  readonly detail: string;
  readonly message: string;
  /** true = detail 已在 `errors.ts` 登记，调用方可据此分支（迁移/重试/终止）。 */
  readonly controlFlow: boolean;
  readonly subReason?: ProgressSubReason;
};

/** 已登记的 detail，按顶层码索引；来源是 `errors.ts`，不是本文件。 */
const REGISTERED_DETAILS: Partial<Record<RejectionCode, readonly string[]>> = {
  TRACE_INSUFFICIENT: ERROR_DETAILS.TRACE_INSUFFICIENT,
  CANDIDATE_INVALID: ERROR_DETAILS.CANDIDATE_INVALID,
  AUTHORIZATION_REQUIRED: ERROR_DETAILS.AUTHORIZATION_REQUIRED,
  ENVIRONMENT_UNSUPPORTED: ERROR_DETAILS.ENVIRONMENT_UNSUPPORTED,
  BUDGET_EXCEEDED: ERROR_DETAILS.BUDGET_EXCEEDED,
};

/**
 * TRD §5.6 补充的 detail：只作诊断，未进 §3.14 登记表，因此不得参与控制流。
 * 冻结前须先登记；登记后本表项应删除并改走 `REGISTERED_DETAILS`。
 */
export const DIAGNOSTIC_DETAILS = {
  anchor_not_found: 'CANDIDATE_INVALID',
  assertion_ambiguous: 'CANDIDATE_INVALID',
  edit_budget_exceeded: 'CANDIDATE_INVALID',
  rejected_direction_repeat: 'CANDIDATE_INVALID',
  region_missing: 'CANDIDATE_INVALID',
  postcondition_missing: 'CANDIDATE_INVALID',
  duplicate_step_id: 'CANDIDATE_INVALID',
  container_constraint_violation: 'CANDIDATE_INVALID',
  variable_unbound: 'CANDIDATE_INVALID',
  evidence_ref_missing: 'CANDIDATE_INVALID',
} as const satisfies Record<string, RejectionCode>;

export type DiagnosticDetail = keyof typeof DIAGNOSTIC_DETAILS;

/** 已登记、可参与控制流的 detail 清单（测试与审查卡直接读取）。 */
export function isControlFlowDetail(code: RejectionCode, detail: string): boolean {
  return (REGISTERED_DETAILS[code] ?? []).includes(detail);
}

/** 拒绝码自检：顶层码必须属于契约里的 5 个拒绝码。 */
function assertRejectionCode(code: string): asserts code is RejectionCode {
  if (!rejectionCodeSchema.safeParse(code).success) {
    throw new RangeError(`not a registered rejection code: ${code}`);
  }
}

/**
 * 构造一条拒绝。detail 必须二选一：该码已登记的 detail，或 `DIAGNOSTIC_DETAILS`
 * 中归属该码的诊断 detail；否则抛 `RangeError`（禁止现编 detail）。
 */
export function rejection(
  code: RejectionCode,
  detail: string,
  message: string,
  subReason?: ProgressSubReason,
): Rejection {
  assertRejectionCode(code);
  if (message.trim().length === 0) {
    throw new RangeError('rejection message must not be empty');
  }

  const controlFlow = isControlFlowDetail(code, detail);
  if (controlFlow) {
    // 再次核对来源表，防止 REGISTERED_DETAILS 与 errors.ts 漂移。
    if (!isRegisteredDetail(code, detail)) {
      throw new RangeError(`${detail} is not registered for ${code} in errors.ts`);
    }
  } else if (DIAGNOSTIC_DETAILS[detail as DiagnosticDetail] !== code) {
    throw new RangeError(`unknown ${code} detail: ${detail}`);
  }

  if (subReason !== undefined && detail !== 'progress_fields_missing') {
    throw new RangeError('subReason is only defined for progress_fields_missing');
  }
  if (detail === 'progress_fields_missing' && subReason === undefined) {
    throw new RangeError('progress_fields_missing requires a subReason');
  }

  return subReason === undefined
    ? { code, detail, message, controlFlow }
    : { code, detail, message, controlFlow, subReason };
}

/** 编译内部的控制流：抛出后由 `compile()` 转成 `{ok:false}` 结果，不越过模块边界。 */
export class CompileRejected extends Error {
  readonly rejection: Rejection;

  constructor(value: Rejection) {
    super(value.message);
    this.name = 'CompileRejected';
    this.rejection = value;
  }
}

/** 抛出编译拒绝（内部用；调用方见 `compile()` 的返回值）。 */
export function reject(
  code: RejectionCode,
  detail: string,
  message: string,
  subReason?: ProgressSubReason,
): never {
  throw new CompileRejected(rejection(code, detail, message, subReason));
}
