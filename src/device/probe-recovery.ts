import type { FrameRef, RelPoint } from '../contracts/common.js';
import type {
  InputDispatchResult,
  InputMode,
  InputOptions,
  ProbeRecoveryResult,
  StableFrame,
  StableScreenshotOptions,
} from '../contracts/device.js';
import { probeRecoveryResultSchema } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { ProbeRecovery } from '../contracts/game.js';

/**
 * 探测判定 `verified` 后的目标恢复（TRD §6.4 探测流程第 5 步）。
 *
 * 两种策略：
 * - `restore_click`：用已接受的输入方式点击 `restorePoint`；
 * - `auto`：先用键盘通道按一次 Escape，没有可观察变化再试 `restorePoint`。
 *
 * 三条语义：
 * 1. 恢复失败不是探测失败：本函数只返回 `recovery`，不改变 probe 的 `verified`。
 * 2. 最多恢复一次，不循环；`timeoutMs` 是等待可观察变化的上限。
 * 3. 缺坐标、缺键盘通道时 `attempted=false` 并写明原因，绝不编造一次发送。
 *
 * 成功判据是「恢复输入之后画面与探测后帧不同」，与设备层现有断言无关：
 * 恢复点没有声明后置断言，画面变化是唯一可核实的事实。
 */

export const DEFAULT_PROBE_RECOVERY_TIMEOUT_MS = 3_000;

/** `auto` 先给 Escape 一个短窗口；失败后再用剩余的 `timeoutMs` 试 restorePoint。 */
export const PROBE_RECOVERY_ESCAPE_WAIT_MS = 800;

export type ProbeRecoveryPorts = {
  click(point: RelPoint, opts: InputOptions): Promise<InputDispatchResult>;
  key(keys: string[], opts: InputOptions): Promise<InputDispatchResult>;
  screenshotStable(opts: StableScreenshotOptions): Promise<StableFrame>;
  nowIso(): string;
  clock(): number;
};

export async function recoverProbeTarget(args: {
  readonly recover: ProbeRecovery;
  readonly inputMode: InputMode;
  readonly keyMode: InputMode | 'unverified';
  /** 探测 `verified` 时的后帧；恢复后画面与它相同即“没有变化”。 */
  readonly after: FrameRef;
  readonly ports: ProbeRecoveryPorts;
  readonly signal?: AbortSignal;
}): Promise<ProbeRecoveryResult> {
  const { recover, ports } = args;
  const timeoutMs = recover.timeoutMs ?? DEFAULT_PROBE_RECOVERY_TIMEOUT_MS;
  const deadline = ports.clock() + timeoutMs;
  const notes: string[] = [];
  let attempted = false;
  let recovered = false;

  const remaining = (): number => Math.max(1, deadline - ports.clock());

  const options = (mode: InputMode, waitMs: number): InputOptions => ({
    mode,
    timeoutMs: Math.max(1, Math.min(waitMs, remaining())),
    ...(mode === 'foreground'
      ? { foregroundConsent: { grantedAt: ports.nowIso(), scope: 'probe-recovery' } }
      : {}),
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
  });

  const changed = async (waitMs: number): Promise<boolean> => {
    const frame = await ports.screenshotStable({
      since: args.after,
      timeoutMs: Math.max(1, Math.min(waitMs, remaining())),
      ...(args.signal !== undefined ? { signal: args.signal } : {}),
    });
    return frame.observedChange;
  };

  const restorePoint = recover.restorePoint;
  const restore = async (): Promise<void> => {
    if (restorePoint === undefined) {
      notes.push('restore_click needs a restorePoint; no recovery click was sent');
      return;
    }
    attempted = true;
    const result = await ports.click(restorePoint, options(args.inputMode, timeoutMs));
    if (result.outcome !== 'sent') {
      notes.push(`restore click ${result.outcome}`);
      return;
    }
    recovered = await changed(remaining());
    if (!recovered) {
      notes.push(`restore click produced no visible change within ${timeoutMs}ms`);
    }
  };

  try {
    if (recover.strategy === 'restore_click') {
      await restore();
    } else {
      let escapeMayHaveLanded = false;
      if (args.keyMode === 'unverified') {
        notes.push('keyboard channel is unverified; escape was not sent');
      } else {
        attempted = true;
        const result = await ports.key(['escape'], options(args.keyMode, timeoutMs));
        if (result.outcome === 'unknown') {
          // 已发出但结果不可确认：再点 restorePoint 可能叠加两次输入。
          escapeMayHaveLanded = true;
          notes.push('escape outcome unknown; restore click skipped');
        } else if (result.outcome !== 'sent') {
          notes.push(`escape ${result.outcome}`);
        } else if (await changed(Math.min(PROBE_RECOVERY_ESCAPE_WAIT_MS, remaining()))) {
          recovered = true;
          notes.push('escape restored the target');
        } else {
          notes.push('escape produced no visible change');
        }
      }
      if (!recovered && !escapeMayHaveLanded) await restore();
    }
  } catch (error) {
    if (error instanceof CapyAgentError && error.code === ERROR.DEVICE_CANCELLED) throw error;
    notes.push(`recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    recovered = false;
  }

  return probeRecoveryResultSchema.parse({
    attempted,
    recovered,
    strategy: recover.strategy,
    ...(notes.length === 0 ? {} : { note: notes.join('; ') }),
  });
}
