import type {
  GoalAcceptance,
  RecordStatusResponse,
  RecordStopResponse,
} from '../../contracts/ipc.js';

/**
 * 录制控制条状态（设计规范 §6.2 / 状态板 05）。
 *
 * 录制不是运行：`goal:submit(mode=record)` 的受理结果没有 `runId`，录制标识与
 * Trace 路径来自 `record:status`。状态迁移全是纯函数，组件只做投影。
 */
export type RecordingState =
  | { readonly status: 'idle' }
  | {
      readonly status: 'active';
      readonly recordingId: string;
      readonly tracePath: string;
      readonly goalText: string;
      readonly startedAt: string;
      readonly stopping: boolean;
    }
  | {
      readonly status: 'stopped';
      readonly recordingId: string;
      readonly tracePath: string;
      readonly steps: number;
      readonly actions: number;
      readonly stoppedAt: string;
    }
  | {
      readonly status: 'error';
      readonly recordingId?: string;
      readonly tracePath?: string;
      readonly goalText?: string;
      readonly startedAt?: string;
      readonly code?: string;
      readonly message: string;
    };

export const IDLE_RECORDING: RecordingState = { status: 'idle' };

/** 进入停止中（pending）；保留 recordingId/trace，等待主进程终态回执或事件。 */
export function recordingStopping(previous: RecordingState): RecordingState {
  if (previous.status === 'active') return { ...previous, stopping: true };
  if (previous.status === 'error' && previous.recordingId !== undefined) {
    return {
      status: 'active',
      recordingId: previous.recordingId,
      tracePath: previous.tracePath ?? '',
      goalText: previous.goalText ?? '',
      startedAt: previous.startedAt ?? '',
      stopping: true,
    };
  }
  return previous;
}

/** `record:status` → 界面状态；同一 recordingId 的刷新保留目标与开始时间。 */
export function recordingFromStatus(
  status: RecordStatusResponse,
  previous: RecordingState = IDLE_RECORDING,
): RecordingState {
  if (
    status.active !== true ||
    status.recordingId === undefined ||
    status.tracePath === undefined
  ) {
    return IDLE_RECORDING;
  }
  const same =
    (previous.status === 'active' || previous.status === 'error') &&
    previous.recordingId === status.recordingId;
  return {
    status: 'active',
    recordingId: status.recordingId,
    tracePath: status.tracePath,
    goalText: same ? (previous.goalText ?? '') : '',
    startedAt: same ? (previous.startedAt ?? '') : '',
    stopping: false,
  };
}

/**
 * `goal:submit(mode=record)` 的受理结果 → 录制态。
 *
 * 只有「已受理且没有 runId」才是录制；状态查询必须确认主进程真的在录制，
 * 否则给出明确错误而不是一条看似开始的空录制。
 */
export function recordingAfterAcceptance(
  acceptance: GoalAcceptance,
  status: RecordStatusResponse,
  input: { readonly goalText: string; readonly now: string },
): RecordingState {
  if (!acceptance.accepted || acceptance.runId !== undefined) return IDLE_RECORDING;
  const next = recordingFromStatus(status);
  if (next.status !== 'active') {
    return { status: 'error', code: 'RECORD_NOT_ACTIVE', message: '' };
  }
  return { ...next, goalText: input.goalText, startedAt: input.now };
}

/** 停止成功的回执（trace 已写盘 + 步骤数）。 */
export function recordingStopped(
  recordingId: string,
  receipt: RecordStopResponse,
  now: string,
): RecordingState {
  return {
    status: 'stopped',
    recordingId,
    tracePath: receipt.tracePath,
    steps: receipt.steps,
    actions: receipt.actions,
    stoppedAt: now,
  };
}

/** 停止失败 / 状态读取失败：保留 recordingId 与 trace，界面可重试停止。 */
export function recordingFailure(
  previous: RecordingState,
  failure: { readonly code?: string; readonly message: string },
): RecordingState {
  const kept = previous.status === 'active' || previous.status === 'error' ? previous : undefined;
  return {
    status: 'error',
    ...(kept?.recordingId === undefined ? {} : { recordingId: kept.recordingId }),
    ...(kept?.tracePath === undefined || kept.tracePath === ''
      ? {}
      : { tracePath: kept.tracePath }),
    ...(kept?.goalText === undefined || kept.goalText === '' ? {} : { goalText: kept.goalText }),
    ...(kept?.startedAt === undefined || kept.startedAt === ''
      ? {}
      : { startedAt: kept.startedAt }),
    ...(failure.code === undefined ? {} : { code: failure.code }),
    message: failure.message,
  };
}
