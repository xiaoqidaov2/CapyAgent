import { z } from 'zod';
import type { RelPoint } from './common.js';
import { contentHashSchema, frameRefSchema, regionSchema, relPointSchema } from './common.js';
import { errorCodeSchema } from './errors.js';
import {
  exeIdentitySchema,
  gameProfileRefSchema,
  probeTargetSchema,
  windowModeSchema,
} from './game.js';
import type { Assertion, AssertionResult } from './workflow.js';

/**
 * 设备层契约（TRD §3.10、§6.1–§6.7）。
 *
 * 边界：只暴露截图、输入、窗口绑定、能力探测与取消；不暴露通用 Win32 操作，
 * 不依赖 `core/*`，MaaFramework 的类型与句柄不越过本模块（§6）。
 * `Assertion` / `AssertionResult` 只以类型形式引用，运行时断言求值由注入的
 * `ProbeVerifier` 完成（§6.1）。
 */

/* ------------------------------------------------------------------ primitives */

export const windowsCaptureModeSchema = z.enum(['frame_pool', 'print_window']);
export const captureModeSchema = z.enum([...windowsCaptureModeSchema.options, 'x11_xgetimage']);
export type CaptureMode = z.infer<typeof captureModeSchema>;

/** 输入方式；是否被游戏接受由探测决定，不由能力声明保证（§6.1、§6.4）。 */
export const inputModeSchema = z.enum([
  'post_message',
  'send_message_with_window_pos',
  'anchored_touch',
  'foreground',
]);
export type InputMode = z.infer<typeof inputModeSchema>;

/** 客户区物理像素尺寸；屏幕位置在 `monitor.bounds` 记录（§6.2）。 */
export const clientAreaSchema = z.strictObject({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type ClientArea = z.infer<typeof clientAreaSchema>;

export const maaFrameworkVersionSchema = z.strictObject({
  major: z.number().int().nonnegative(),
  minor: z.number().int().nonnegative(),
  patch: z.number().int().nonnegative(),
  prerelease: z.string().min(1).optional(),
});
export type MaaFrameworkVersion = z.infer<typeof maaFrameworkVersionSchema>;

export const bindingIdentitySchema = z.strictObject({
  package: z.string().min(1),
  version: z.string().min(1),
});
export type BindingIdentity = z.infer<typeof bindingIdentitySchema>;

/** Windows 进程完整性级别（TRD §6.9A）。低完整性向高完整性窗口发送可能被静默丢弃。 */
export const integrityLevelSchema = z.enum(['untrusted', 'low', 'medium', 'high', 'system']);
export type IntegrityLevel = z.infer<typeof integrityLevelSchema>;

export const anchoredTouchUnavailableReasonSchema = z.enum([
  'not_exposed',
  'api_incompatible',
  'windows_too_old',
]);
export type AnchoredTouchUnavailableReason = z.infer<typeof anchoredTouchUnavailableReasonSchema>;

/** 启动时探测的静态能力（§6.1）。 */
export const deviceCapabilitiesSchema = z.strictObject({
  platform: z.literal('windows'),
  captureModes: z.array(windowsCaptureModeSchema),
  inputModes: z.array(inputModeSchema),
  anchoredTouchAvailability: z.enum(['available', 'unavailable']),
  anchoredTouchUnavailableReason: anchoredTouchUnavailableReasonSchema.optional(),
  maaFrameworkVersion: maaFrameworkVersionSchema,
  piVersion: z.string().min(1),
  binding: bindingIdentitySchema,
  windowsBuild: z.string().min(1),
});
export type DeviceCapabilities = z.infer<typeof deviceCapabilitiesSchema>;

export const linuxDeviceCapabilitiesSchema = z.strictObject({
  platform: z.literal('linux'),
  backend: z.literal('x11'),
  captureModes: z.array(z.literal('x11_xgetimage')),
  inputModes: z.array(z.literal('foreground')),
  binding: bindingIdentitySchema,
});
export type LinuxDeviceCapabilities = z.infer<typeof linuxDeviceCapabilitiesSchema>;
export type PlatformDeviceCapabilities = DeviceCapabilities | LinuxDeviceCapabilities;

/* --------------------------------------------------------------------- windows */

export const windowFilterSchema = z.strictObject({
  gameProfileRef: gameProfileRefSchema,
  processName: z.string().min(1).optional(),
  className: z.string().min(1).optional(),
  includeMinimized: z.boolean().optional(),
});
export type WindowFilter = z.infer<typeof windowFilterSchema>;

export const windowSummarySchema = z.strictObject({
  hwndHex: z.string().min(1),
  pid: z.number().int().positive(),
  title: z.string(),
  className: z.string().min(1),
  processName: z.string().min(1),
  clientArea: clientAreaSchema,
  dpi: z.number().positive(),
  minimized: z.boolean(),
  /**
   * 窗口是否匹配当前游戏档案（窗口类名或进程名）。设备层不知道档案，只有装配了运行
   * 配置的主进程能判断，因此是可选的补充字段；缺省表示未判断，界面不显示徽标。
   */
  matchesProfile: z.boolean().optional(),
});
export type WindowSummary = z.infer<typeof windowSummarySchema>;

export const windowTargetExpectationSchema = z.strictObject({
  processName: z.string().min(1).optional(),
  className: z.string().min(1).optional(),
});

export const windowTargetSchema = z.strictObject({
  gameProfileRef: gameProfileRefSchema,
  hwndHex: z.string().min(1),
  expected: windowTargetExpectationSchema.optional(),
});
export type WindowTarget = z.infer<typeof windowTargetSchema>;

export const monitorBoundsSchema = z.strictObject({
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type MonitorBounds = z.infer<typeof monitorBoundsSchema>;

export const monitorSchema = z.strictObject({
  bounds: monitorBoundsSchema,
  primary: z.boolean(),
});
export type Monitor = z.infer<typeof monitorSchema>;

/** 绑定结果；`bindingId` 只标识本次绑定，不进入探测缓存键（§3.10）。 */
export const windowBindingSchema = z.strictObject({
  bindingId: z.string().min(1),
  hwndHex: z.string().min(1),
  pid: z.number().int().positive(),
  processStartedAt: z.iso.datetime().optional(),
  title: z.string(),
  className: z.string().min(1),
  processName: z.string().min(1),
  exeIdentity: exeIdentitySchema.optional(),
  clientArea: clientAreaSchema,
  dpi: z.number().positive(),
  windowMode: windowModeSchema,
  minimized: z.boolean(),
  monitor: monitorSchema.optional(),
  boundAt: z.iso.datetime(),
});
export type WindowBinding = z.infer<typeof windowBindingSchema>;

/* ------------------------------------------------------------------ screenshot */

export const abortSignalSchema = z.custom<AbortSignal>(
  (value) => typeof AbortSignal !== 'undefined' && value instanceof AbortSignal,
  { message: 'expected an AbortSignal' },
);

export const screenshotOptionsSchema = z.strictObject({
  mode: captureModeSchema.optional(),
  region: regionSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
  signal: abortSignalSchema.optional(),
});
export type ScreenshotOptions = z.infer<typeof screenshotOptionsSchema>;

/** 绑定层原样透传的 PNG 帧；`width/height` 是实际截图空间，不是客户区（§6.3）。 */
export const frameSchema = z.strictObject({
  data: z.instanceof(Uint8Array),
  mime: z.literal('image/png'),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  space: z.literal('screenshot'),
  mode: captureModeSchema,
  capturedAt: z.iso.datetime(),
  captureMs: z.number().nonnegative(),
  contentHash: contentHashSchema,
});
export type Frame = z.infer<typeof frameSchema>;

/** `screenshotStable` 选项（Issue #30）。缺省：超时 1000ms、轮询 40ms。 */
export const stableScreenshotOptionsSchema = z.strictObject({
  timeoutMs: z.number().int().positive().optional(),
  pollIntervalMs: z.number().int().positive().optional(),
  /** 与哪一帧比；缺省与内部缓存的上一帧比。 */
  since: frameRefSchema.optional(),
  signal: abortSignalSchema.optional(),
});
export type StableScreenshotOptions = z.infer<typeof stableScreenshotOptionsSchema>;

/**
 * 稳定帧：一定是 `Frame`，另带本次等待的判定。
 *
 * `stable=false` 表示等到 `timeoutMs` 也没等到「画面先变化、再连续两帧相同」；
 * 此时 `data` 是最后一帧，调用方不得把它当成稳定画面（Issue #30）。
 */
export const stableFrameSchema = frameSchema.extend({
  stable: z.boolean(),
  /** 是否观察到与参考帧（`since` 或内部上一帧）不同的画面。 */
  observedChange: z.boolean(),
  /** 本次从开始到返回一共截了几帧。 */
  polls: z.number().int().nonnegative(),
  /** 本次等待耗时（设备时钟）；超时帧不会超过 `timeoutMs` 太多。 */
  elapsedMs: z.number().nonnegative(),
});
export type StableFrame = z.infer<typeof stableFrameSchema>;

/* ---------------------------------------------------------------------- input */

export const foregroundConsentSchema = z.strictObject({
  grantedAt: z.iso.datetime(),
  scope: z.string().min(1),
});
export type ForegroundConsent = z.infer<typeof foregroundConsentSchema>;

export const mouseButtonSchema = z.enum(['left', 'right', 'middle']);
export type MouseButton = z.infer<typeof mouseButtonSchema>;

export const pointerClickCountSchema = z.union([z.literal(1), z.literal(2)]);
export type PointerClickCount = z.infer<typeof pointerClickCountSchema>;

export const inputAxisSchema = z.enum(['horizontal', 'vertical']);
export type InputAxis = z.infer<typeof inputAxisSchema>;

/** Bounded gesture/move/hold duration shared by model-facing input actions. */
export const MIN_INPUT_DURATION_MS = 20;
export const MAX_INPUT_DURATION_MS = 5000;
export const MAX_TYPE_TEXT_LENGTH = 1024;
const inputDurationSchema = z.number().int().min(MIN_INPUT_DURATION_MS).max(MAX_INPUT_DURATION_MS);

const boundedPointerMoveSchema = z.strictObject({
  to: relPointSchema,
  durationMs: inputDurationSchema,
});

/**
 * Strict model/device input union (T13). Every coordinate is normalized to the
 * latest observed client area; no raw down/up state can be expressed, so a
 * model can never leave a key or pointer button pressed.
 */
export const inputActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('tap'),
    point: relPointSchema,
    button: mouseButtonSchema.default('left'),
    count: pointerClickCountSchema.default(1),
  }),
  z.strictObject({
    kind: z.literal('move'),
    to: relPointSchema,
    durationMs: inputDurationSchema,
  }),
  z.strictObject({
    kind: z.literal('drag'),
    from: relPointSchema,
    to: relPointSchema,
    button: mouseButtonSchema.default('left'),
    durationMs: inputDurationSchema,
  }),
  z.strictObject({
    kind: z.literal('hold'),
    /** A key name (`Enter`, `space`, …) or mouse button (`left`/`right`/`middle`). */
    keyOrButton: z.string().min(1).max(64),
    durationMs: inputDurationSchema,
  }),
  z
    .strictObject({
      kind: z.literal('wheel'),
      point: relPointSchema,
      axis: inputAxisSchema,
      /** Signed notches: negative/positive direction, magnitude 1–12. */
      steps: z.number().int().min(-12).max(12),
    })
    .refine((action) => action.steps !== 0, { message: 'wheel steps must be non-zero' }),
  z.strictObject({
    kind: z.literal('key'),
    /** 1–4 keys pressed together; released in reverse order. */
    chord: z.array(z.string().min(1).max(64)).min(1).max(4),
    /** Optional bounded pointer move while the chord is held. */
    move: boundedPointerMoveSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('typeText'),
    text: z.string().min(1).max(MAX_TYPE_TEXT_LENGTH),
    /** Sensitive text is handed to the human, never dispatched or traced. */
    sensitive: z.boolean().optional(),
  }),
]);
export type InputAction = z.infer<typeof inputActionSchema>;
export type InputActionKind = InputAction['kind'];

export const inputOptionsSchema = z.strictObject({
  mode: inputModeSchema,
  timeoutMs: z.number().int().positive().optional(),
  signal: abortSignalSchema.optional(),
  foregroundConsent: foregroundConsentSchema.optional(),
  /** Pointer button for click/tap gestures; defaults to left. */
  button: mouseButtonSchema.optional(),
  /** Single or double click; defaults to single. */
  count: pointerClickCountSchema.optional(),
});
export type InputOptions = z.infer<typeof inputOptionsSchema>;

/** 拖拽选项：在 `InputOptions` 基础上增加中间移动步数（§6.1）。 */
export const dragOptionsSchema = inputOptionsSchema.extend({
  steps: z.number().int().min(1).max(64).optional(),
  /** 拖拽总时长；缺省由实现估算。 */
  durationMs: z.number().int().positive().max(10000).optional(),
  /** Pointer button; defaults to left. Right/middle need a binding that exposes them. */
  button: mouseButtonSchema.optional(),
});
export type DragOptions = z.infer<typeof dragOptionsSchema>;

export const inputOutcomeSchema = z.enum(['sent', 'not_sent', 'unknown']);
export type InputOutcome = z.infer<typeof inputOutcomeSchema>;

export const dispatchPointSchema = z.strictObject({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
});
export type DispatchPoint = z.infer<typeof dispatchPointSchema>;

/**
 * 输入结果三态：`sent` 已调用发送；`not_sent` 确定未发送（可安全重试）；
 * `unknown` 已调用发送但结果不可确认（按待确认副作用处理，§6.7、LY-15）。
 */
export const inputDispatchResultSchema = z.strictObject({
  mode: inputModeSchema,
  dispatched: z.boolean(),
  outcome: inputOutcomeSchema,
  point: dispatchPointSchema.optional(),
  at: z.iso.datetime(),
  dispatchMs: z.number().nonnegative(),
  errorCode: errorCodeSchema.optional(),
});
export type InputDispatchResult = z.infer<typeof inputDispatchResultSchema>;

/** Evidence captured immediately before/after one trusted-host input gesture. */
export const inputEvidenceSchema = z.strictObject({
  frame: frameRefSchema.optional(),
  hwndHex: z.string().min(1).optional(),
  generation: z.number().int().nonnegative().optional(),
  clientArea: clientAreaSchema.optional(),
  dpi: z.number().positive().optional(),
  foreground: z.boolean().optional(),
  observedAt: z.iso.datetime(),
});
export type InputEvidence = z.infer<typeof inputEvidenceSchema>;

export const inputReleaseSchema = z.strictObject({
  ok: z.boolean(),
  /** Inputs released successfully, in release order. */
  released: z.array(z.string().min(1)),
  /** Inputs whose release failed; any entry disables further desktop writes. */
  failed: z.array(z.string().min(1)),
  /** True when a release failure disabled this desktop's write channel. */
  writeDisabled: z.boolean(),
  message: z.string().min(1).optional(),
});
export type InputRelease = z.infer<typeof inputReleaseSchema>;

/** Receipt returned by `InputSession.perform` (T13). */
export const inputReceiptSchema = z.strictObject({
  actionKind: z.enum(['tap', 'move', 'drag', 'hold', 'wheel', 'key', 'typeText']),
  mode: inputModeSchema,
  dispatched: z.boolean(),
  effect: inputOutcomeSchema,
  before: inputEvidenceSchema.optional(),
  after: inputEvidenceSchema.optional(),
  /** True when the after frame content hash differs from the before frame. */
  changed: z.boolean().optional(),
  release: inputReleaseSchema,
  /** Set when sensitive input was routed to the human instead of the desktop. */
  handoff: z.literal('human').optional(),
  /** True when sensitive content was omitted from this receipt. */
  redacted: z.boolean().optional(),
  dispatchMs: z.number().nonnegative(),
  at: z.iso.datetime(),
  errorCode: errorCodeSchema.optional(),
});
export type InputReceipt = z.infer<typeof inputReceiptSchema>;

/** 探测前后对比项（PRD §5.1、§6.4）。`opacity` 归一化为 0–1；非分层窗口为 null。 */
export const windowStateSchema = z.strictObject({
  windowExists: z.boolean(),
  minimized: z.boolean(),
  foregroundHwndHex: z.string(),
  topmost: z.boolean(),
  zOrderKey: z.string().min(1),
  layered: z.boolean(),
  opacity: z.number().min(0).max(1).nullable(),
  cursor: z.strictObject({ x: z.number(), y: z.number() }),
  clientArea: clientAreaSchema,
  dpi: z.number().positive(),
  sampledAt: z.iso.datetime(),
});
export type WindowState = z.infer<typeof windowStateSchema>;

/* ---------------------------------------------------------------------- probe */

/**
 * 探测缓存键（PRD §5.1、§6.4）。PID、窗口标题、`bindingId`、`screenshotSpace`
 * 不进入；绑定包名与精确版本按 §6.9A 加入，版本漂移即失效。
 */
export const probeCacheKeySchema = z.strictObject({
  schemaVersion: z.literal(1),
  gameProfileRef: gameProfileRefSchema,
  exeIdentity: exeIdentitySchema.optional(),
  windowClass: z.string().min(1),
  windowMode: windowModeSchema,
  clientArea: clientAreaSchema,
  dpi: z.number().positive(),
  monitorTopologySignature: z.string().min(1),
  maaFramework: maaFrameworkVersionSchema,
  piVersion: z.string().min(1),
  binding: bindingIdentitySchema,
  hostIntegrity: integrityLevelSchema,
  gameIntegrity: integrityLevelSchema,
});
export type ProbeCacheKey = z.infer<typeof probeCacheKeySchema>;

export const probeAttemptSchema = z.strictObject({
  mode: inputModeSchema,
  accepted: z.boolean(),
  stateChanged: z.boolean(),
  foregroundChanged: z.boolean(),
  cursorMoved: z.boolean(),
  unexpectedWindowChanges: z.array(z.string().min(1)),
  errorCode: errorCodeSchema.optional(),
});
export type ProbeAttempt = z.infer<typeof probeAttemptSchema>;

export const probeStatusSchema = z.enum(['verified', 'unverified', 'no_accepted_mode', 'failed']);
export type ProbeStatus = z.infer<typeof probeStatusSchema>;

export const anchoredTouchOutcomeSchema = z.enum(['verified', 'unavailable', 'disabled']);
export type AnchoredTouchOutcome = z.infer<typeof anchoredTouchOutcomeSchema>;

/**
 * 探测后的目标恢复结果（TRD §6.4 探测流程第 5 步）。
 *
 * `attempted=false` 表示没有发送任何恢复输入（缺坐标或没有可用键盘通道），
 * 不是恢复成功；`recovered=false` 只说明恢复输入没有带来可观察变化，
 * 不改写 probe 的 `verified` 判定。
 */
export const probeRecoveryResultSchema = z.strictObject({
  attempted: z.boolean(),
  recovered: z.boolean(),
  strategy: z.enum(['auto', 'restore_click']),
  note: z.string().min(1).optional(),
});
export type ProbeRecoveryResult = z.infer<typeof probeRecoveryResultSchema>;

export const inputProbeResultSchema = z.strictObject({
  status: probeStatusSchema,
  inputMode: inputModeSchema.or(z.literal('unverified')),
  keyMode: inputModeSchema.or(z.literal('unverified')),
  captureMode: captureModeSchema,
  cacheHit: z.boolean(),
  cacheKeyHash: contentHashSchema,
  anchoredTouch: anchoredTouchOutcomeSchema,
  attempts: z.array(probeAttemptSchema),
  before: z.strictObject({ frame: frameRefSchema, window: windowStateSchema }).optional(),
  after: z.strictObject({ frame: frameRefSchema, window: windowStateSchema }).optional(),
  anchoredTouchSideEffect: z
    .strictObject({
      flashObserved: z.boolean(),
      recovered: z.boolean(),
      note: z.string().min(1).optional(),
    })
    .optional(),
  /** 置为 `verified` 后的 recover 结果；恢复失败不改变 `status`。 */
  recovery: probeRecoveryResultSchema.optional(),
  decidedAt: z.iso.datetime(),
});
export type InputProbeResult = z.infer<typeof inputProbeResultSchema>;

export const probePlanSchema = z.strictObject({
  binding: windowBindingSchema,
  cacheKey: probeCacheKeySchema,
  target: probeTargetSchema.optional(),
  allowForeground: z.boolean(),
  modes: z.array(inputModeSchema).optional(),
});
export type ProbePlan = z.infer<typeof probePlanSchema>;

export const probeCacheResultSchema = z.strictObject({
  inputMode: inputModeSchema.or(z.literal('unverified')),
  keyMode: inputModeSchema.or(z.literal('unverified')),
  captureMode: windowsCaptureModeSchema,
  anchoredTouch: anchoredTouchOutcomeSchema,
  decidedAt: z.iso.datetime(),
});

export const probeCacheRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  keyHash: contentHashSchema,
  key: probeCacheKeySchema,
  result: probeCacheResultSchema,
  probeLog: z.array(probeAttemptSchema),
  evidenceRefs: z.array(z.string().min(1)),
  status: z.enum(['verified', 'suspect']),
  suspicion: z
    .strictObject({
      reason: z.literal('repeated_replay_failure'),
      runIds: z.array(z.string().min(1)).min(1),
      markedAt: z.iso.datetime(),
    })
    .optional(),
});
export type ProbeCacheRecord = z.infer<typeof probeCacheRecordSchema>;

/** 由运行时注入的断言求值器；设备层不依赖 `core/*`（§6.1）。 */
export interface ProbeVerifier {
  verifyStateChanged(args: {
    assertions: Assertion[];
    before: Frame;
    after: Frame;
  }): Promise<{ passed: boolean; results: AssertionResult[] }>;
}

/* ------------------------------------------------------------------ environment */

export const displayHandleResolutionSchema = z.enum(['matched', 'fallback_by_bounds', 'failed']);
export type DisplayHandleResolution = z.infer<typeof displayHandleResolutionSchema>;

/** 环境指纹（§6.4，写入 Trace/诊断包/运行报告）；恢复运行不一致即重新探测。 */
const envFingerprintFields = {
  schemaVersion: z.literal(1),
  gameProfileRef: gameProfileRefSchema,
  exeIdentity: exeIdentitySchema.optional(),
  windowClass: z.string().min(1),
  windowMode: windowModeSchema,
  clientArea: clientAreaSchema,
  dpi: z.number().positive(),
  screenshotSpace: z.strictObject({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  monitorTopologySignature: z.string().min(1),
  recordedAt: z.iso.datetime(),
};

export const windowsEnvFingerprintSchema = z.strictObject({
  ...envFingerprintFields,
  captureMode: windowsCaptureModeSchema,
  displayHandleResolution: displayHandleResolutionSchema,
  contentProtected: z.boolean(),
  inputMode: inputModeSchema.or(z.literal('unverified')),
  maaFrameworkVersion: maaFrameworkVersionSchema,
  piVersion: z.string().min(1),
  binding: bindingIdentitySchema,
  hostIntegrity: integrityLevelSchema,
  gameIntegrity: integrityLevelSchema,
  windowsBuild: z.string().min(1),
});
export type WindowsEnvFingerprint = z.infer<typeof windowsEnvFingerprintSchema>;

export const linuxEnvFingerprintSchema = z.strictObject({
  ...envFingerprintFields,
  platform: z.literal('linux'),
  backend: z.literal('x11'),
  displayId: z.string().min(1),
  captureMode: z.literal('x11_xgetimage'),
  inputMode: z.enum(['foreground', 'unverified']),
  inputVerification: z.enum(['transport_only', 'not_exercised']),
  binding: bindingIdentitySchema,
});
export type LinuxEnvFingerprint = z.infer<typeof linuxEnvFingerprintSchema>;
export const envFingerprintSchema = z.union([
  windowsEnvFingerprintSchema,
  linuxEnvFingerprintSchema,
]);
export type EnvFingerprint = z.infer<typeof envFingerprintSchema>;

/* --------------------------------------------------------------------- errors */

export const cancelReasonSchema = z.enum([
  'user_stop',
  'run_timeout',
  'budget_exhausted',
  'shutdown',
  'window_lost',
]);
export type CancelReason = z.infer<typeof cancelReasonSchema>;

/**
 * 设备层错误形状。实现抛出 `CapyAgentError`（`errors.ts`），字段与本形状兼容；
 * 模块间只传已登记错误码（§3.14、§6.1）。
 */
export const deviceErrorSchema = z.strictObject({
  code: errorCodeSchema,
  detail: z.string().min(1).optional(),
  message: z.string().min(1),
  retryable: z.boolean(),
});
export type DeviceError = z.infer<typeof deviceErrorSchema>;

/* ----------------------------------------------------------------------- port */

export interface DevicePort {
  /** 同步读取启动时探测的静态能力。 */
  capabilities(): PlatformDeviceCapabilities;
  listWindows(filter: WindowFilter): Promise<WindowSummary[]>;
  bind(target: WindowTarget): Promise<WindowBinding>;
  screenshot(opts?: ScreenshotOptions): Promise<Frame>;
  /**
   * 截到画面稳定为止（Issue #30）：先观察到与 `since`（缺省为设备缓存的上一帧）
   * 不同的画面，再等到连续两帧相同；超时返回最后一帧并标记 `stable=false`。
   */
  screenshotStable(opts?: StableScreenshotOptions): Promise<StableFrame>;
  click(point: RelPoint, opts: InputOptions): Promise<InputDispatchResult>;
  /**
   * 拖拽：从 `from` 按下，沿直线移动到 `to` 抬起（§6.1）。
   * 卡牌类界面把「出牌」实现为拖动到目标，单次 click 不足以触发；
   * `steps` 决定中间移动事件数，缺省由实现决定。
   */
  drag(from: RelPoint, to: RelPoint, opts: DragOptions): Promise<InputDispatchResult>;
  key(keys: string[], opts: InputOptions): Promise<InputDispatchResult>;
  /** Bounded long-press; implementations must release the key in a finally block. */
  hold?(key: string, durationMs: number, opts: InputOptions): Promise<InputDispatchResult>;
  /** Relative mouse move (pixels, Maa `post_relative_move`). */
  move?(delta: { dx: number; dy: number }, opts: InputOptions): Promise<InputDispatchResult>;
  /** Mouse wheel scroll (Maa `post_scroll`; multiples of 120 recommended). */
  wheel?(delta: { dx: number; dy: number }, opts: InputOptions): Promise<InputDispatchResult>;
  /** Multiple keys held simultaneously; implementations release all in finally. */
  chord?(keys: string[], opts: InputOptions): Promise<InputDispatchResult>;
  /** Bounded mouse-button hold; implementations must release in finally. */
  holdButton?(
    button: MouseButton,
    durationMs: number,
    opts: InputOptions,
  ): Promise<InputDispatchResult>;
  /** Absolute normalized move with bounded duration (device adapter dependent). */
  moveTo?(to: RelPoint, durationMs: number, opts: InputOptions): Promise<InputDispatchResult>;
  /** Scroll at a normalized client point (Maa `post_scroll`; 120 units per notch). */
  wheelAt?(
    point: RelPoint,
    axis: InputAxis,
    steps: number,
    opts: InputOptions,
  ): Promise<InputDispatchResult>;
  /** Bounded text input (≤1024 chars); sensitive text never reaches the device. */
  typeText?(text: string, opts: InputOptions): Promise<InputDispatchResult>;
  /** 不发送输入；取消时立即中止。 */
  wait(ms: number, signal?: AbortSignal): Promise<void>;
  queryWindowState(): Promise<WindowState>;
  probeInput(plan: ProbePlan, signal?: AbortSignal): Promise<InputProbeResult>;
  /** 同步、可随时调用；返回后不再开始新的输入发送（§6.7）。 */
  cancel(reason: CancelReason): void;
}
