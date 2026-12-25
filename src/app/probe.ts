import { createHash } from 'node:crypto';
import type { EvidenceRef } from '../contracts/common.js';
import type {
  CaptureMode,
  DevicePort,
  DisplayHandleResolution,
  EnvFingerprint,
  InputMode,
  InputProbeResult,
  IntegrityLevel,
  Monitor,
  PlatformDeviceCapabilities,
  ProbeCacheKey,
  ProbePlan,
  WindowBinding,
} from '../contracts/device.js';
import {
  envFingerprintSchema,
  probeCacheKeySchema,
  windowsCaptureModeSchema,
} from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { GameProfileRef, ProbeTarget } from '../contracts/game.js';
import type { RunRequest } from '../contracts/run.js';
import type { Clock, ProbeOutcome, RuntimeProbe } from '../core/loop/ports.js';
import type { ProbeCacheStore } from '../core/probe/cache.js';
import { isCacheUsable, recordFromProbe } from '../core/probe/cache.js';

/**
 * 真实探测端口（TRD §4.2、§6.4、§6.9A）。
 *
 * 一次探测做四件事：按 §6.4 组装 `ProbeCacheKey`、查缓存、没有可用缓存就跑
 * `device.probeInput`、把结果翻译成循环要的 `ProbeOutcome`。
 *
 * 两条边界：
 *   1. **绑定只来自组合根。** `DevicePort` 没有“读当前绑定”的方法，本类构造时
 *      收下 `ensureBoundWindow()` 返回的 `WindowBinding`，绝不从窗口状态重拼。
 *   2. **不编造指纹字段。** 能从设备实测拿到的（客户区、DPI、截图尺寸、窗口类、
 *      显示器几何）都取实测值；设备端口不暴露的两项（`displayHandleResolution`、
 *      `contentProtected`）由组合根显式声明并打印，不在这里猜。
 *
 * 无安全探测目标时 fail-closed：`ProbeOutcome.inputMode` 的类型是 `InputMode`，
 * 表达不了 `unverified`；把某个未验证的方式写进事件等于谎报“已验证”。因此这里
 * 以 `ENVIRONMENT_UNSUPPORTED` 结束（见报告中的契约缺口）。
 */

/** 完整性级别比较；下标越小权限越低。 */
const INTEGRITY_RANK: Record<IntegrityLevel, number> = {
  untrusted: 0,
  low: 1,
  medium: 2,
  high: 3,
  system: 4,
};

/**
 * 组合根必须声明的两项环境事实。设备端口没有对应字段，值来自装配时的判断，
 * 会在 `--dry-run` 与运行报告里逐项打印；探测层不替它们编默认值。
 */
export type ProbeEnvironment = {
  readonly hostIntegrity: IntegrityLevel;
  readonly gameIntegrity: IntegrityLevel;
  readonly displayHandleResolution: DisplayHandleResolution;
  readonly contentProtected: boolean;
};

/**
 * Explicit capability evidence (0.2.0, T10). A default input/capture mode or an
 * assumed integrity level is never evidence: read-only capture and measured
 * input are reported separately, and only `verified` entries can be used as a
 * probe success.
 */
export type CapabilityVerification = 'unknown' | 'unsupported' | 'verified';

export type CaptureCapabilityState = {
  readonly status: CapabilityVerification;
  readonly mode?: CaptureMode;
  readonly frameWidth?: number;
  readonly frameHeight?: number;
  readonly frameSha256?: string;
  readonly reason?: string;
};

export type InputCapabilityState = {
  readonly status: CapabilityVerification;
  readonly mode?: InputMode;
  readonly reason?: string;
};

export type ClaimedCapabilityAssessment = {
  readonly capture: CaptureCapabilityState;
  readonly input: InputCapabilityState;
};

export function classifyCaptureResult(args: {
  mode?: CaptureMode;
  width?: number;
  height?: number;
  contentHash?: string;
  errorCode?: string;
  errorMessage?: string;
}): CaptureCapabilityState {
  if (
    args.mode !== undefined &&
    args.width !== undefined &&
    args.height !== undefined &&
    args.width > 0 &&
    args.height > 0
  ) {
    return {
      status: 'verified',
      mode: args.mode,
      frameWidth: args.width,
      frameHeight: args.height,
      ...(args.contentHash === undefined ? {} : { frameSha256: args.contentHash }),
    };
  }
  const reason = args.errorMessage ?? args.errorCode ?? 'no capture measurement';
  // Terminal environment failures mean this target cannot be captured as-is;
  // transient host/timeout failures stay unknown instead of becoming unsupported.
  if (
    args.errorCode === ERROR.DEVICE_CAPTURE_FAILED ||
    args.errorCode === ERROR.DEVICE_GEOMETRY_UNSUPPORTED ||
    args.errorCode === ERROR.ENVIRONMENT_UNSUPPORTED ||
    args.errorCode === ERROR.DEVICE_WINDOW_LOST
  ) {
    return { status: 'unsupported', reason };
  }
  return { status: 'unknown', reason };
}

export function classifyInputProbeResult(
  result: InputProbeResult | null | undefined,
): InputCapabilityState {
  if (result === null || result === undefined) {
    return { status: 'unknown', reason: 'input was not measured' };
  }
  if (result.status === 'verified' && result.inputMode !== 'unverified') {
    return { status: 'verified', mode: result.inputMode };
  }
  if (result.status === 'no_accepted_mode') {
    return { status: 'unsupported', reason: 'no input mode was accepted' };
  }
  if (result.status === 'failed') {
    return { status: 'unsupported', reason: 'input probe failed' };
  }
  return { status: 'unknown', reason: 'input probe returned unverified' };
}

export type DeviceRuntimeProbeOptions = {
  readonly device: DevicePort;
  readonly binding: WindowBinding;
  readonly gameProfileRef: GameProfileRef;
  readonly probeTargets: readonly ProbeTarget[];
  readonly cache: ProbeCacheStore;
  readonly clock: Clock;
  readonly environment: ProbeEnvironment;
  /** 覆盖探测方式顺序；缺省按设备层固定顺序。 */
  readonly modes?: readonly InputMode[];
};

/**
 * 显示器拓扑签名（TRD §6.4 失效条件 8）。
 *
 * `DevicePort` 只回报目标窗口所在显示器，没有显示器枚举，因此签名只覆盖
 * “绑定的那块屏”的位置、尺寸与是否主屏。数量变化不在此签名内，这是设备端口
 * 的已知缺口，不是这里补一个假字段能解决的。
 */
export function monitorTopologySignature(monitor: Monitor): string {
  const { x, y, width, height } = monitor.bounds;
  return `monitor:${x},${y},${width}x${height};primary=${monitor.primary ? 'yes' : 'no'}`;
}

/** 键排序后的 JSON；与设备层 `hashProbeCacheKey` 必须逐字节一致。 */
function canonicalJson(value: unknown): string {
  const canonicalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonicalize);
    if (input !== null && typeof input === 'object') {
      const source = input as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        const entry = source[key];
        if (entry !== undefined) sorted[key] = canonicalize(entry);
      }
      return sorted;
    }
    return input;
  };
  return JSON.stringify(canonicalize(value));
}

/** `sha256(canonical JSON of ProbeCacheKey)`（TRD §6.4 `cacheKeyHash`）。 */
export function probeCacheKeyHash(key: ProbeCacheKey): string {
  return createHash('sha256')
    .update(Buffer.from(canonicalJson(key), 'utf8'))
    .digest('hex');
}

export function buildProbeCacheKey(args: {
  readonly binding: WindowBinding;
  readonly gameProfileRef: GameProfileRef;
  readonly capabilities: PlatformDeviceCapabilities;
  readonly environment: ProbeEnvironment;
}): ProbeCacheKey {
  const { binding, gameProfileRef, capabilities, environment } = args;
  if (capabilities.platform !== 'windows')
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'Windows probe requires Windows device capabilities',
    );
  const monitor = binding.monitor;
  if (monitor === undefined) {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'the bound window reports no monitor; a probe cache key cannot be built honestly',
    );
  }
  return probeCacheKeySchema.parse({
    schemaVersion: 1,
    gameProfileRef,
    ...(binding.exeIdentity === undefined ? {} : { exeIdentity: binding.exeIdentity }),
    windowClass: binding.className,
    windowMode: binding.windowMode,
    clientArea: binding.clientArea,
    dpi: binding.dpi,
    monitorTopologySignature: monitorTopologySignature(monitor),
    maaFramework: capabilities.maaFrameworkVersion,
    piVersion: capabilities.piVersion,
    binding: capabilities.binding,
    hostIntegrity: environment.hostIntegrity,
    gameIntegrity: environment.gameIntegrity,
  });
}

export function buildEnvFingerprint(args: {
  readonly binding: WindowBinding;
  readonly gameProfileRef: GameProfileRef;
  readonly capabilities: PlatformDeviceCapabilities;
  readonly environment: ProbeEnvironment;
  readonly screenshotSpace: { width: number; height: number };
  readonly captureMode: EnvFingerprint['captureMode'];
  readonly inputMode: EnvFingerprint['inputMode'];
  readonly recordedAt: string;
}): EnvFingerprint {
  const { binding, gameProfileRef, capabilities, environment } = args;
  if (capabilities.platform !== 'windows')
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'Windows probe requires Windows device capabilities',
    );
  const monitor = binding.monitor;
  if (monitor === undefined) {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'the bound window reports no monitor; an environment fingerprint cannot be built honestly',
    );
  }
  return envFingerprintSchema.parse({
    schemaVersion: 1,
    gameProfileRef,
    ...(binding.exeIdentity === undefined ? {} : { exeIdentity: binding.exeIdentity }),
    windowClass: binding.className,
    windowMode: binding.windowMode,
    clientArea: binding.clientArea,
    dpi: binding.dpi,
    screenshotSpace: args.screenshotSpace,
    captureMode: args.captureMode,
    displayHandleResolution: environment.displayHandleResolution,
    monitorTopologySignature: monitorTopologySignature(monitor),
    contentProtected: environment.contentProtected,
    inputMode: args.inputMode,
    maaFrameworkVersion: capabilities.maaFrameworkVersion,
    piVersion: capabilities.piVersion,
    binding: capabilities.binding,
    hostIntegrity: environment.hostIntegrity,
    gameIntegrity: environment.gameIntegrity,
    windowsBuild: capabilities.windowsBuild,
    recordedAt: args.recordedAt,
  });
}

/** 尝试过的探测方式与错误码，用于失败信息；不编造，只列设备真的报过的。 */
function attemptSummary(result: InputProbeResult): string {
  if (result.attempts.length === 0) return 'no attempt was made';
  return result.attempts
    .map((attempt) => {
      const flags = [
        attempt.accepted ? 'accepted' : 'rejected',
        attempt.stateChanged ? 'state_changed' : 'no_state_change',
        ...(attempt.errorCode === undefined ? [] : [attempt.errorCode]),
      ];
      return `${attempt.mode}:${flags.join('/')}`;
    })
    .join(', ');
}

export class DeviceRuntimeProbe implements RuntimeProbe {
  private readonly options: DeviceRuntimeProbeOptions;

  constructor(options: DeviceRuntimeProbeOptions) {
    this.options = options;
  }

  async run(args: { request: RunRequest; signal: AbortSignal }): Promise<ProbeOutcome> {
    const { request, signal } = args;
    const { device, binding, gameProfileRef, environment, clock } = this.options;
    if (signal.aborted) throw signal.reason;

    const capabilities = device.capabilities();
    const cacheKey = buildProbeCacheKey({
      binding,
      gameProfileRef,
      capabilities,
      environment,
    });
    const keyHash = probeCacheKeyHash(cacheKey);

    // §6.9A：`exeIdentity` 缺失时禁止跨会话 verified 缓存（改每次重探）。
    if (binding.exeIdentity !== undefined) {
      const record = await this.options.cache.read(keyHash);
      if (isCacheUsable(record) && record.result.inputMode !== 'unverified') {
        // 缓存命中不点探测，但仍截一帧：`screenshotSpace` 只能从真实帧量出来，
        // 而且证据引用要指向本次运行的真实帧。
        const frame = await device.screenshot({ signal });
        return {
          inputMode: record.result.inputMode,
          captureMode: frame.mode,
          cacheHit: true,
          evidenceRefs: [{ frameSha256: frame.contentHash }],
          envFingerprint: buildEnvFingerprint({
            binding,
            gameProfileRef,
            capabilities,
            environment,
            screenshotSpace: { width: frame.width, height: frame.height },
            captureMode: frame.mode,
            inputMode: record.result.inputMode,
            recordedAt: new Date(clock.now()).toISOString(),
          }),
          clientArea: binding.clientArea,
        };
      }
    }

    const target = this.options.probeTargets[0];
    if (target === undefined) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'the game profile declares no safe probe target; unverified input is not representable in ProbeOutcome',
      );
    }

    const plan: ProbePlan = {
      binding,
      cacheKey,
      target,
      // 前台方式要的是用户同意；同意只来自本次请求，不从环境猜。
      allowForeground: request.foregroundConsent !== undefined,
      ...(this.options.modes === undefined ? {} : { modes: [...this.options.modes] }),
    };

    const result = await device.probeInput(plan, signal);
    if (result.status !== 'verified') this.fail(result, environment);

    const inputMode = result.inputMode;
    if (inputMode === 'unverified') {
      throw new CapyAgentError(
        ERROR.DEVICE_PROBE_FAILED,
        'probe reported verified with an unverified input mode',
      );
    }
    const before = result.before;
    if (before === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_PROBE_FAILED,
        'probe reported verified without a before frame',
      );
    }

    const evidenceRefs: EvidenceRef[] = [{ frameSha256: before.frame.sha256 }];
    const after = result.after;
    if (after !== undefined && after.frame.sha256 !== before.frame.sha256) {
      evidenceRefs.push({ frameSha256: after.frame.sha256 });
    }

    if (binding.exeIdentity !== undefined) {
      await this.options.cache.write(
        recordFromProbe({
          plan,
          keyHash,
          result: {
            inputMode,
            keyMode: result.keyMode,
            captureMode: windowsCaptureModeSchema.parse(result.captureMode),
            anchoredTouch: result.anchoredTouch,
            decidedAt: result.decidedAt,
            attempts: result.attempts,
          },
          evidenceRefs: evidenceRefs
            .map((ref) => ref.frameSha256)
            .filter((hash): hash is string => hash !== undefined),
        }),
      );
    }

    return {
      inputMode,
      captureMode: result.captureMode,
      cacheHit: false,
      evidenceRefs,
      envFingerprint: buildEnvFingerprint({
        binding,
        gameProfileRef,
        capabilities,
        environment,
        screenshotSpace: { width: before.frame.width, height: before.frame.height },
        captureMode: result.captureMode,
        inputMode,
        recordedAt: new Date(clock.now()).toISOString(),
      }),
      clientArea: binding.clientArea,
      ...(result.recovery !== undefined ? { recovery: result.recovery } : {}),
    };
  }

  /**
   * 探测未通过：按 §6.9A 区分“目标不接受输入”与“宿主权限低于游戏”。
   * 后者是可恢复结果，提示用户以管理员身份重启设备宿主后重探。
   */
  private fail(result: InputProbeResult, environment: ProbeEnvironment): never {
    const summary = attemptSummary(result);
    const elevated =
      INTEGRITY_RANK[environment.hostIntegrity] < INTEGRITY_RANK[environment.gameIntegrity];
    if (result.status === 'unverified') {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        `probe returned unverified (${summary})`,
      );
    }
    if (result.status === 'no_accepted_mode') {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        `no input mode was accepted by the game (${summary})`,
        { detail: elevated ? 'input_requires_elevation' : 'input_not_accepted' },
      );
    }
    throw new CapyAgentError(ERROR.DEVICE_PROBE_FAILED, `probe failed (${summary})`);
  }
}
