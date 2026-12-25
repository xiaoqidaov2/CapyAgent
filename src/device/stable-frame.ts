import type { Frame, StableFrame } from '../contracts/device.js';
import { stableFrameSchema } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';

/**
 * 点击后等画面稳定再返回后帧（Issue #30）。
 *
 * 判定不是「和上一帧不同就返回」：Godot 切场景是连续几十毫秒的重绘，
 * 只要求不同会在动画第一帧就返回。这里要求两步都成立：
 *
 * 1. 至少有一帧与参考帧（`since`，缺省为设备上一帧）不同；
 * 2. 之后连续两帧内容相同，说明这段重绘已经停下。
 *
 * 超时返回最后一帧并标记 `stable=false`；调用方必须自己决定是否接受它，
 * 不能把超时帧当成稳定画面。
 *
 * 69ms/帧的截图（实测）远大于 40ms 轮询；轮询间隔只是两次截图之间的间隔，
 * 实际节奏由截图本身决定。`maxPolls` 是给冻结时钟的测试实现的兜底，避免
 * 时钟不前进时死循环。
 */

export const DEFAULT_STABLE_TIMEOUT_MS = 1_000;
export const DEFAULT_STABLE_POLL_INTERVAL_MS = 40;

export type CaptureStableFrameArgs = {
  readonly capture: () => Promise<Frame>;
  readonly wait: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** 参考帧哈希；缺省时把本次第一帧当基线，等下一帧与它相同。 */
  readonly referenceHash?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
};

export async function captureStableFrame(args: CaptureStableFrameArgs): Promise<StableFrame> {
  const timeoutMs = args.timeoutMs ?? DEFAULT_STABLE_TIMEOUT_MS;
  const pollIntervalMs = args.pollIntervalMs ?? DEFAULT_STABLE_POLL_INTERVAL_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'screenshotStable needs a positive timeout',
    );
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'screenshotStable needs a positive poll interval',
    );
  }

  const started = args.now();
  const maxPolls = Math.ceil(timeoutMs / pollIntervalMs) + 1;
  let previousHash = args.referenceHash;
  let observedChange = false;
  let last: Frame | undefined;
  let polls = 0;

  while (polls < maxPolls) {
    const frame = await args.capture();
    last = frame;
    polls += 1;

    if (previousHash !== undefined && frame.contentHash !== previousHash) {
      observedChange = true;
    }
    const settledWithReference =
      previousHash !== undefined && observedChange && frame.contentHash === previousHash;
    const settledWithoutReference =
      args.referenceHash === undefined &&
      previousHash !== undefined &&
      frame.contentHash === previousHash;
    if (settledWithReference || settledWithoutReference) {
      return mark(frame, true, observedChange, polls, args.now() - started);
    }

    previousHash = frame.contentHash;
    const elapsed = args.now() - started;
    if (elapsed >= timeoutMs || polls >= maxPolls) break;
    await args.wait(Math.max(1, Math.min(pollIntervalMs, timeoutMs - elapsed)));
  }

  // 循环至少执行一次，且 capture 抛错会直接向上传播；这里 last 一定存在。
  if (last === undefined) {
    throw new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'screenshotStable captured no frame');
  }
  return mark(last, false, observedChange, polls, args.now() - started);
}

function mark(
  frame: Frame,
  stable: boolean,
  observedChange: boolean,
  polls: number,
  elapsedMs: number,
): StableFrame {
  return stableFrameSchema.parse({
    ...frame,
    stable,
    observedChange,
    polls,
    elapsedMs: Math.max(0, elapsedMs),
  });
}
