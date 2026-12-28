import type { StableFrame } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { decodePng } from '../core/verify/png.js';

/**
 * 冷启动就绪门（Issue #31）。
 *
 * 问题不是「窗口没出现」，而是「窗口出现了，画面还是启动画面」：探测点击落在
 * 还没渲染的菜单上，前后帧没有状态变化，探测只能报 `DEVICE_PROBE_FAILED`。
 * 所以绑上窗口后、探测之前，必须先等到可点击的界面真的画出来。
 *
 * 为什么不用 `screenshotStable` 的 `stable===true` 当门槛：实测（#30）菜单背景
 * 一直在动，两帧内容哈希永远不相等，`stable` 永远是 false；用它当门槛只会
 * 每次都等到超时。这里换一个可判定的结构判据：
 *
 *   1. 把帧解码后压到 16×9 的粗网格，每格取平均亮度——这抹掉了粒子、光晕、
 *      云这类小范围动画，只留版面结构（谁在哪、亮暗分区）。
 *   2. 相邻两帧同一格亮度差超过 `CELL_DELTA` 才算「这一格变了」；变化的格子
 *      超过 `CHANGED_RATIO` 才算「结构变了」（局部动画不会过线，加载页→菜单
 *      这种整版更换一定过线）。
 *   3. 连续 `quietMs` 内没有结构变化，且画面不是整片纯色（黑屏/白屏同样
 *      “不动”，但那不是可点击的界面），就判定就绪。
 *
 * 超时不是失败：调用方记 `window.readiness`（status=timeout）后照常探测，让
 * 探测自己去给结论。这里只负责等，不替运行判对错。
 */

/** 粗网格：列 × 行。 */
export const READINESS_GRID = { columns: 16, rows: 9 } as const;

/** 单格平均亮度差超过它才算这一格变了（0–255）。 */
export const READINESS_CELL_DELTA = 24;

/**
 * 比较两帧时，变化格子占比超过它才算「整版换了一屏」——启动序列换阶段用这个
 * 口径（加载页 → 菜单），局部动画不会过线。
 */
export const READINESS_CHANGED_RATIO = 0.1;

/**
 * 安静判据的阈值：占比低于它视为「结构上没有在动」。比 `READINESS_CHANGED_RATIO`
 * 低一个量级，是因为淡入淡出每帧只动一点点；用换屏阈值等安静，会在一屏淡入
 * 到一半时就判成安静（实测：公司 logo 还在描边时就「安静」了）。
 */
export const READINESS_MOTION_RATIO = 0.02;

/**
 * 至少要看见过几次整版换屏，才允许判定就绪。冷启动的实测序列是
 * 黑屏 → 描边动画 → 公司 logo（静止数秒）→ 黑屏 → 主菜单，一共 3 次整版变化。
 * 只等「安静」会在公司 logo 上收工，而那一步点击不会改变任何状态；把门槛定在
 * 2 次，是因为启动序列至少要有「开场画面 → 目标界面」这一翻。翻不够就等超时，
 * 超时照常探测——晚一点不致命，早一点会误判环境不支持。
 */
export const READINESS_MIN_CHANGES = 2;

/** 整版亮度极差低于它视为纯色画面（黑屏、白屏、单色加载页）。 */
export const READINESS_BLANK_SPREAD = 12;

export const DEFAULT_READINESS_TIMEOUT_MS = 30_000;
export const DEFAULT_READINESS_POLL_INTERVAL_MS = 400;
export const DEFAULT_READINESS_QUIET_MS = 1_500;

export type WindowReadiness = {
  readonly status: 'settled' | 'timeout';
  /** 等待总耗时（注入时钟）。 */
  readonly elapsedMs: number;
  /** 这段时间一共截了几帧（设备自己报的 `polls` 之和）。 */
  readonly polls: number;
  /** 就绪门的预算是多少；status=timeout 表示用完了。 */
  readonly timeoutMs: number;
  /** 结束时就绪判据要求的安静时长。 */
  readonly quietMs: number;
  /** 结构比较的次数；0 表示一帧都没比过。 */
  readonly comparisons: number;
  /** 看见过几次整版换屏（启动序列翻页）。 */
  readonly changes: number;
  /** 等待期间截图失败的次数（窗口启动中会短暂改尺寸/DPI）。 */
  readonly captureErrors: number;
  /** 最后一次截图失败的原文；没有失败时省略。 */
  readonly lastCaptureError?: string;
};

export type ReadinessPhase = 'started' | 'settled' | 'timeout';

export type WaitForWindowReadyArgs = {
  /** 只需要截图能力；测试用假设备。 */
  readonly device: { screenshotStable(opts?: StableScreenshotOptionsLike): Promise<StableFrame> };
  readonly clock: { now(): number };
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly quietMs?: number;
  /** 至少要看见几次整版换屏；缺省 `READINESS_MIN_CHANGES`。 */
  readonly minChanges?: number;
  readonly signal?: AbortSignal;
  /** 截图失败后到下一次轮询之间的等待；缺省真 sleep。 */
  readonly wait?: (ms: number) => Promise<void>;
  /** 事件回调：started 在等待前，settled/timeout 在等待结束。 */
  readonly onEvent?: (phase: ReadinessPhase, elapsedMs: number, polls: number) => void;
};

type StableScreenshotOptionsLike = {
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
};

/**
 * 一帧的结构指纹：粗网格平均亮度（0–255），网格固定，与截图分辨率无关。
 * 解不出 PNG 时返回 undefined，调用方退回内容哈希判定。
 */
export function structuralSignature(frame: StableFrame): number[] | undefined {
  let image: { width: number; height: number; pixels: Uint8Array };
  try {
    image = decodePng(frame.data);
  } catch {
    return undefined;
  }
  const { columns, rows } = READINESS_GRID;
  const sums = new Float64Array(columns * rows);
  const counts = new Uint32Array(columns * rows);
  // 大图按步长取样：1080p 全采也只是几十毫秒，但没必要每次轮询都付。
  const stride = Math.max(1, Math.round(Math.sqrt((image.width * image.height) / 400_000)));
  for (let y = 0; y < image.height; y += stride) {
    const row = Math.min(rows - 1, Math.floor((y * rows) / image.height));
    for (let x = 0; x < image.width; x += stride) {
      const column = Math.min(columns - 1, Math.floor((x * columns) / image.width));
      const pixel = (y * image.width + x) * 4;
      const luma =
        0.2126 * (image.pixels[pixel] ?? 0) +
        0.7152 * (image.pixels[pixel + 1] ?? 0) +
        0.0722 * (image.pixels[pixel + 2] ?? 0);
      const cell = row * columns + column;
      sums[cell] = (sums[cell] ?? 0) + luma;
      counts[cell] = (counts[cell] ?? 0) + 1;
    }
  }
  return Array.from(sums, (sum, index) => {
    const count = counts[index] ?? 0;
    return count === 0 ? 0 : sum / count;
  });
}

/** 变化格子占比；形状不一致按整版变化处理。 */
export function structuralChangeRatio(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 1;
  let changed = 0;
  for (let index = 0; index < a.length; index += 1) {
    if (Math.abs((a[index] ?? 0) - (b[index] ?? 0)) > READINESS_CELL_DELTA) changed += 1;
  }
  return changed / a.length;
}

/** 纯色画面：整版亮度极差很小，没有可点击的结构。 */
export function isBlankSignature(signature: readonly number[]): boolean {
  if (signature.length === 0) return true;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of signature) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return max - min < READINESS_BLANK_SPREAD;
}

/**
 * 等到窗口画面可以点击为止。
 *
 * 每次轮询用 `screenshotStable`（它自带「两帧相同」的快路径，静态画面能提前
 * 返回），拿到最新帧后只看结构判据。预算用完返回 status=timeout，不抛错。
 */
export async function waitForWindowReady(args: WaitForWindowReadyArgs): Promise<WindowReadiness> {
  const timeoutMs = args.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  const pollIntervalMs = args.pollIntervalMs ?? DEFAULT_READINESS_POLL_INTERVAL_MS;
  const quietMs = args.quietMs ?? DEFAULT_READINESS_QUIET_MS;
  const minChanges = args.minChanges ?? READINESS_MIN_CHANGES;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'window readiness needs a positive timeout',
    );
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'window readiness needs a positive poll interval',
    );
  }
  if (!Number.isFinite(quietMs) || quietMs <= 0) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'window readiness needs a positive quiet span',
    );
  }

  const started = args.clock.now();
  const wait =
    args.wait ??
    ((ms: number): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  let polls = 0;
  let comparisons = 0;
  let changes = 0;
  let captureErrors = 0;
  let lastCaptureError: string | undefined;
  let quietSince: number | undefined;
  let previousSignature: number[] | undefined;
  let previousHash: string | undefined;
  // 回合上限：时钟被冻结（测试）时也不死循环。
  const maxRounds = Math.ceil(timeoutMs / pollIntervalMs) + 2;

  args.onEvent?.('started', 0, 0);

  const isCancelled = (): boolean => args.signal?.aborted === true;
  for (let round = 0; round < maxRounds; round += 1) {
    if (isCancelled()) {
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'window readiness cancelled', {
        retryable: true,
      });
    }
    const remaining = timeoutMs - Math.max(0, args.clock.now() - started);
    if (remaining <= 0) break;
    let frame: StableFrame;
    try {
      frame = await args.device.screenshotStable({
        timeoutMs: Math.max(1, Math.min(remaining, pollIntervalMs)),
        ...(args.signal === undefined ? {} : { signal: args.signal }),
      });
    } catch (error) {
      // 取消必须中止；其余截图失败（启动中窗口会短暂改尺寸/DPI）记一次继续等，
      // 让探测在预算用完后自己给结论——在就绪门里提前判死只会误报环境不支持。
      if (isCancelled()) throw error;
      if (error instanceof CapyAgentError && error.code === ERROR.DEVICE_CANCELLED) throw error;
      captureErrors += 1;
      lastCaptureError = error instanceof Error ? error.message : String(error);
      await wait(Math.max(1, Math.min(pollIntervalMs, remaining)));
      continue;
    }
    polls += frame.polls;
    const now = args.clock.now();

    const signature = structuralSignature(frame);
    let quiet = false;
    if (signature !== undefined && previousSignature !== undefined) {
      const ratio = structuralChangeRatio(previousSignature, signature);
      comparisons += 1;
      if (ratio > READINESS_CHANGED_RATIO) changes += 1;
      // 只有「整版没动」且不是纯色才算安静；淡入淡出会超过 MOTION 阈值而重置。
      quiet = ratio <= READINESS_MOTION_RATIO && !isBlankSignature(signature);
    } else if (signature === undefined && previousHash !== undefined) {
      // 图片解不出来（非 PNG 帧）时退回内容哈希：相同才算安静，纯色无从判断。
      comparisons += 1;
      quiet = frame.contentHash === previousHash;
    }
    if (signature !== undefined) previousSignature = signature;
    previousHash = frame.contentHash;

    // 换屏次数不够时，再安静也不收工：那是启动序列里的一屏静态画面。
    if (quiet && changes >= minChanges) {
      quietSince ??= now;
      if (now - quietSince >= quietMs) {
        args.onEvent?.('settled', now - started, polls);
        return {
          status: 'settled',
          elapsedMs: Math.max(0, now - started),
          polls,
          timeoutMs,
          quietMs,
          comparisons,
          changes,
          captureErrors,
          ...(lastCaptureError === undefined ? {} : { lastCaptureError }),
        };
      }
    } else {
      quietSince = undefined;
    }
  }

  const finished = Math.max(0, args.clock.now() - started);
  args.onEvent?.('timeout', finished, polls);
  return {
    status: 'timeout',
    elapsedMs: finished,
    polls,
    timeoutMs,
    quietMs,
    comparisons,
    changes,
    captureErrors,
    ...(lastCaptureError === undefined ? {} : { lastCaptureError }),
  };
}
