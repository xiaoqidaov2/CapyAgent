import type { Frame, ProbeVerifier } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { FRAME_OBSERVATION_TTL_MS } from '../contracts/run-context.js';
import type { Assertion, AssertionResult } from '../contracts/workflow.js';
import type { AssertionEvaluator, Clock } from '../core/loop/ports.js';
import { frameFreshness } from '../core/run-context.js';

/**
 * 探测断言求值器（TRD §6.4、§6.1 `ProbeVerifier`）。
 *
 * 设备层只负责“点一下、前后各截一帧”，是否被游戏接受由这里判定：探测目标的
 * `expectChange` 必须在**后帧成立且前帧不成立**。只有“变了”还不够——一个一直
 * 为真的断言证明不了这次点击送达；只有“后帧成立”也不够——前帧已成立说明变化
 * 与点击无关。
 *
 * 求值走注入的 `AssertionEvaluator`：识别类断言需要真实识别引擎，像素类断言
 * 本地解码即可。没有识别引擎时，OCR 断言自然判失败，探测因此 fail-closed。
 */

export type StateChangeVerifierOptions = {
  readonly evaluator: AssertionEvaluator;
  /** 单次求值上限；缺省 5 秒。 */
  readonly timeoutMs?: number;
  /** T12: reject frames older than `maxFrameAgeMs` instead of trusting them. */
  readonly requireFreshFrames?: boolean;
  readonly maxFrameAgeMs?: number;
  readonly clock?: Clock;
};

export type StateChangeVerification = {
  readonly passed: boolean;
  readonly results: AssertionResult[];
  /** Content hashes of the evidence frames actually compared. */
  readonly evidence: { readonly beforeHash: string; readonly afterHash: string };
};

export class StateChangeVerifier implements ProbeVerifier {
  private readonly evaluator: AssertionEvaluator;
  private readonly timeoutMs: number;
  private readonly requireFreshFrames: boolean;
  private readonly maxFrameAgeMs: number;
  private readonly clock: Clock;

  constructor(options: StateChangeVerifierOptions) {
    this.evaluator = options.evaluator;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.requireFreshFrames = options.requireFreshFrames ?? false;
    this.maxFrameAgeMs = options.maxFrameAgeMs ?? FRAME_OBSERVATION_TTL_MS;
    this.clock = options.clock ?? { now: () => Date.now() };
  }

  async verifyStateChanged(args: {
    assertions: Assertion[];
    before: Frame;
    after: Frame;
  }): Promise<StateChangeVerification> {
    if (this.requireFreshFrames) {
      const now = this.clock.now();
      const afterFresh = frameFreshness(args.after, now, this.maxFrameAgeMs);
      const beforeFresh = frameFreshness(args.before, now, this.maxFrameAgeMs);
      if (!afterFresh.fresh || !beforeFresh.fresh) {
        throw new CapyAgentError(
          ERROR.DEVICE_CAPTURE_FAILED,
          `probe verification refused stale frames (before=${String(beforeFresh.ageMs)}ms, after=${String(afterFresh.ageMs)}ms)`,
          { detail: 'stale_probe_frame' },
        );
      }
    }
    const signal = new AbortController().signal;
    const evidence = {
      beforeHash: args.before.contentHash,
      afterHash: args.after.contentHash,
    };
    const after = await this.evaluator.evaluate({
      assertions: args.assertions,
      frame: args.after,
      timeoutMs: this.timeoutMs,
      signal,
    });
    if (!after.passed) return { passed: false, results: after.results, evidence };

    const before = await this.evaluator.evaluate({
      assertions: args.assertions,
      frame: args.before,
      timeoutMs: this.timeoutMs,
      signal,
    });
    return { passed: !before.passed, results: after.results, evidence };
  }
}
