import { z } from 'zod';

export function isContractError(error: unknown): boolean {
  return error instanceof z.ZodError;
}

/**
 * Branded error codes. Control flow must reference these constants, never a bare
 * string literal (TRD §3.14). New codes are registered here before use.
 */
export const ERROR = {
  CONTRACT_VALIDATION_FAILED: 'CONTRACT_VALIDATION_FAILED',
  CONTRACT_SCHEMA_VERSION_UNSUPPORTED: 'CONTRACT_SCHEMA_VERSION_UNSUPPORTED',
  CONTRACT_PARAM_INVALID: 'CONTRACT_PARAM_INVALID',
  MODEL_TOOL_NOT_ALLOWED: 'MODEL_TOOL_NOT_ALLOWED',
  MODEL_ACTION_INVALID: 'MODEL_ACTION_INVALID',
  MODEL_PARSE_FAILED: 'MODEL_PARSE_FAILED',
  MODEL_TIMEOUT: 'MODEL_TIMEOUT',
  MODEL_AUTH_FAILED: 'MODEL_AUTH_FAILED',
  MODEL_REQUEST_FAILED: 'MODEL_REQUEST_FAILED',
  MODEL_CAPABILITY_UNSUPPORTED: 'MODEL_CAPABILITY_UNSUPPORTED',
  DEVICE_WINDOW_LOST: 'DEVICE_WINDOW_LOST',
  DEVICE_WINDOW_NOT_FOUND: 'DEVICE_WINDOW_NOT_FOUND',
  DEVICE_BINDING_MISMATCH: 'DEVICE_BINDING_MISMATCH',
  DEVICE_MAA_LOAD_FAILED: 'DEVICE_MAA_LOAD_FAILED',
  DEVICE_HOST_START_FAILED: 'DEVICE_HOST_START_FAILED',
  DEVICE_HOST_ZOMBIE: 'DEVICE_HOST_ZOMBIE',
  DEVICE_VERSION_UNANCHORED: 'DEVICE_VERSION_UNANCHORED',
  DEVICE_CAPTURE_FAILED: 'DEVICE_CAPTURE_FAILED',
  DEVICE_GEOMETRY_UNSUPPORTED: 'DEVICE_GEOMETRY_UNSUPPORTED',
  DEVICE_INPUT_UNAVAILABLE: 'DEVICE_INPUT_UNAVAILABLE',
  DEVICE_FOREGROUND_NOT_ALLOWED: 'DEVICE_FOREGROUND_NOT_ALLOWED',
  DEVICE_COORDINATE_OUT_OF_BOUNDS: 'DEVICE_COORDINATE_OUT_OF_BOUNDS',
  DEVICE_TIMEOUT: 'DEVICE_TIMEOUT',
  DEVICE_CANCELLED: 'DEVICE_CANCELLED',
  DEVICE_PROBE_FAILED: 'DEVICE_PROBE_FAILED',
  DEVICE_RECOGNITION_FAILED: 'DEVICE_RECOGNITION_FAILED',
  DEVICE_RECOGNITION_TEMPLATE_MISSING: 'DEVICE_RECOGNITION_TEMPLATE_MISSING',
  DEVICE_RECOGNITION_MODEL_MISSING: 'DEVICE_RECOGNITION_MODEL_MISSING',
  DEVICE_PATH_ESCAPE: 'DEVICE_PATH_ESCAPE',
  DEVICE_COMMAND_REFUSED: 'DEVICE_COMMAND_REFUSED',
  DEVICE_PATCH_FAILED: 'DEVICE_PATCH_FAILED',
  ENVIRONMENT_UNSUPPORTED: 'ENVIRONMENT_UNSUPPORTED',
  WORKFLOW_ASSERTION_FAILED: 'WORKFLOW_ASSERTION_FAILED',
  WORKFLOW_CHECKPOINT_MISMATCH: 'WORKFLOW_CHECKPOINT_MISMATCH',
  TRACE_INSUFFICIENT: 'TRACE_INSUFFICIENT',
  CANDIDATE_INVALID: 'CANDIDATE_INVALID',
  SKILL_PACKAGE_INVALID: 'SKILL_PACKAGE_INVALID',
  SKILL_VERSION_CONFLICT: 'SKILL_VERSION_CONFLICT',
  RUN_ALREADY_ACTIVE: 'RUN_ALREADY_ACTIVE',
  RUN_RESUME_BLOCKED: 'RUN_RESUME_BLOCKED',
  RUN_TRANSITION_INVALID: 'RUN_TRANSITION_INVALID',
  AUTHORIZATION_REQUIRED: 'AUTHORIZATION_REQUIRED',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  STORE_CHECKSUM_MISMATCH: 'STORE_CHECKSUM_MISMATCH',
  STORE_ATOMIC_WRITE_FAILED: 'STORE_ATOMIC_WRITE_FAILED',
  STORE_VERSION_NOT_FOUND: 'STORE_VERSION_NOT_FOUND',
  SCHED_LOCK_CONFLICT: 'SCHED_LOCK_CONFLICT',
  SCHED_MISSED_POLICY_REJECTED: 'SCHED_MISSED_POLICY_REJECTED',
  LOG_PATH_DENIED: 'LOG_PATH_DENIED',
  LOG_FILE_NOT_FOUND: 'LOG_FILE_NOT_FOUND',
  LOG_FILE_TOO_LARGE: 'LOG_FILE_TOO_LARGE',
  IPC_CHANNEL_UNKNOWN: 'IPC_CHANNEL_UNKNOWN',
  IPC_PAYLOAD_INVALID: 'IPC_PAYLOAD_INVALID',
  IPC_RESPONSE_INVALID: 'IPC_RESPONSE_INVALID',
  IPC_INTERNAL_ERROR: 'IPC_INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR)[keyof typeof ERROR];

const ERROR_CODE_VALUES = Object.values(ERROR) as [ErrorCode, ...ErrorCode[]];

export const errorCodeSchema = z.enum(ERROR_CODE_VALUES);

/** Details that participate in control flow; diagnostic-only details stay free-form. */
export const ERROR_DETAILS = {
  TRACE_INSUFFICIENT: [
    'incomplete',
    'goal_not_verified',
    'state_not_repeatable',
    'action_unstructured',
    'no_success_segment',
    'ambiguous_segment',
  ],
  CANDIDATE_INVALID: ['progress_fields_missing', 'progress_config_invalid'],
  ENVIRONMENT_UNSUPPORTED: [
    'capture_unavailable',
    'input_not_accepted',
    'input_requires_elevation',
    'window_mode_mismatch',
  ],
  DEVICE_CAPTURE_FAILED: [
    'black_frame',
    'decode_failed',
    'minimized',
    'wgc_handle_unresolved',
    'content_protected',
  ],
  DEVICE_GEOMETRY_UNSUPPORTED: ['aspect_mismatch', 'dpi_virtualized', 'frame_size_changed'],
  DEVICE_RECOGNITION_FAILED: ['job_failed', 'task_detail_missing', 'node_detail_missing'],
  DEVICE_RECOGNITION_TEMPLATE_MISSING: ['template_not_registered', 'template_load_failed'],
  DEVICE_RECOGNITION_MODEL_MISSING: ['ocr_model_missing', 'ocr_model_load_failed'],
  MODEL_ACTION_INVALID: ['coordinate_out_of_bounds', 'anchor_not_found'],
  MODEL_TOOL_NOT_ALLOWED: ['unknown_tool'],
  MODEL_CAPABILITY_UNSUPPORTED: ['structured_output_unsupported'],
  DEVICE_PATH_ESCAPE: ['out_of_root'],
  DEVICE_COMMAND_REFUSED: ['destructive_pattern', 'executable_not_allowed'],
  DEVICE_PATCH_FAILED: ['patch_not_found', 'patch_ambiguous', 'patch_too_large'],
  DEVICE_INPUT_UNAVAILABLE: ['focus_occupied', 'foreground_not_allowed'],
  DEVICE_HOST_START_FAILED: ['bootstrap_load_failed'],
  DEVICE_HOST_ZOMBIE: ['host_zombie_detected', 'host_ready_timeout'],
  AUTHORIZATION_REQUIRED: ['dangerous_step_unconfirmed'],
  BUDGET_EXCEEDED: [
    'step_budget_exceeded',
    'model_budget_exceeded',
    'duration_budget_exceeded',
    'cost_budget_exceeded',
  ],
} as const satisfies Partial<Record<ErrorCode, readonly string[]>>;

export type ErrorDetail = (typeof ERROR_DETAILS)[keyof typeof ERROR_DETAILS][number];

export type CapyAgentErrorOptions = {
  detail?: string;
  retryable?: boolean;
  cause?: unknown;
};

export class CapyAgentError extends Error {
  readonly code: ErrorCode;
  readonly detail: string | undefined;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options: CapyAgentErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'CapyAgentError';
    this.code = code;
    this.detail = options.detail;
    this.retryable = options.retryable ?? false;
  }
}

export function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODE_VALUES as readonly string[]).includes(value);
}

/** 统一的「错误 → 可读消息」转换；非 Error 值走 String()，不吞内容。 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRegisteredDetail(code: ErrorCode, detail: string): boolean {
  const details = ERROR_DETAILS[code as keyof typeof ERROR_DETAILS];
  return details === undefined ? false : (details as readonly string[]).includes(detail);
}
