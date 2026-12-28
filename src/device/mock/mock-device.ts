import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import type { FrameRef } from '../../contracts/common.js';
import type {
  CancelReason,
  CaptureMode,
  ClientArea,
  DeviceCapabilities,
  DevicePort,
  DragOptions,
  Frame,
  InputDispatchResult,
  InputMode,
  InputOptions,
  InputOutcome,
  InputProbeResult,
  Monitor,
  ProbeAttempt,
  ProbeCacheKey,
  ProbePlan,
  ProbeVerifier,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
  WindowFilter,
  WindowState,
  WindowSummary,
  WindowTarget,
} from '../../contracts/device.js';
import {
  deviceCapabilitiesSchema,
  frameSchema,
  inputDispatchResultSchema,
  inputProbeResultSchema,
  stableScreenshotOptionsSchema,
  windowBindingSchema,
  windowStateSchema,
  windowSummarySchema,
} from '../../contracts/device.js';
import type { ErrorCode } from '../../contracts/errors.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { rememberFrameDigest } from '../../contracts/frame-hash.js';
import type { ProbeTarget, WindowMode } from '../../contracts/game.js';
import type { AssertionResult } from '../../contracts/workflow.js';
import { recoverProbeTarget } from '../probe-recovery.js';
import { captureStableFrame } from '../stable-frame.js';

/**
 * MockDevice（TRD §6.8、§6.10；NFR-02）。
 *
 * 与真实实现共用 `DevicePort` 与 contracts 下的 Zod schema：每个返回值先校验再返回，
 * 因此 Mock 同时是契约一致性检查器。真实窗口、真实输入与模型均不参与。
 *
 * 故障注入（§6.8 表）：
 * - `screenshot/error`、`screenshot/timeout`：截图失败与截图超时；
 * - `markWindowLost()`：绑定后窗口消失；
 * - `click|key/reject`：输入方式被底层拒绝（`DEVICE_INPUT_UNAVAILABLE`）；
 * - `click|key/timeout_before_send`：发送前超时 → `not_sent`；
 * - `click|key/timeout_after_send`：发送后超时 → `unknown`；
 * - `click|key/unknown`：发送结果不可确认 → `unknown`。
 *
 * 输入前置条件按 §6.5 执行：必须先有截图，且帧尺寸自上次截图后未变化；
 * 否则返回 `DEVICE_GEOMETRY_UNSUPPORTED` / `frame_size_changed`。ROI 截图只裁剪
 * 返回帧，坐标换算仍以完整截图空间为准（§6.9A）。
 */

/* --------------------------------------------------------------- default scene */

export const DEFAULT_MOCK_WINDOW: MockWindowDefinition = {
  hwndHex: '0x00000000000A1B2C',
  pid: 4242,
  processStartedAt: '2026-12-08T00:00:00.000Z',
  title: 'Mock Game',
  className: 'MockGameWindow',
  processName: 'mock-game.exe',
  clientArea: { width: 400, height: 300 },
  dpi: 96,
  minimized: false,
  windowMode: 'windowed',
  monitor: {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    primary: true,
  },
};

export const DEFAULT_MOCK_CAPABILITIES: DeviceCapabilities = {
  platform: 'windows',
  captureModes: ['frame_pool', 'print_window'],
  inputModes: ['post_message', 'send_message_with_window_pos', 'anchored_touch', 'foreground'],
  anchoredTouchAvailability: 'available',
  maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
  piVersion: '5.14.2',
  binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
  windowsBuild: '10.0.26100',
};

export type MockWindowDefinition = {
  hwndHex: string;
  pid: number;
  processStartedAt: string;
  title: string;
  className: string;
  processName: string;
  clientArea: ClientArea;
  dpi: number;
  minimized: boolean;
  windowMode: WindowMode;
  monitor: Monitor;
  /** 当前系统前台窗口；缺省等于 `hwndHex`（模拟目标持有焦点）。 */
  foregroundHwndHex?: string;
};

export type MockFault =
  | { method: 'screenshot'; type: 'error'; code?: ErrorCode; detail?: string; message?: string }
  | { method: 'screenshot'; type: 'timeout'; message?: string }
  | { method: 'click' | 'key' | 'drag'; type: 'reject'; message?: string }
  | { method: 'click' | 'key' | 'drag'; type: 'unknown' }
  | { method: 'click' | 'key' | 'drag'; type: 'timeout_before_send' }
  | { method: 'click' | 'key' | 'drag'; type: 'timeout_after_send' };

export type MockMethod =
  | 'capabilities'
  | 'listWindows'
  | 'bind'
  | 'screenshot'
  | 'screenshotStable'
  | 'click'
  | 'drag'
  | 'key'
  | 'hold'
  | 'move'
  | 'wheel'
  | 'chord'
  | 'wait'
  | 'queryWindowState'
  | 'probeInput'
  | 'cancel';

export type MockCall = {
  seq: number;
  method: MockMethod;
  at: string;
  durationMs: number;
  args: unknown;
  outcome: 'ok' | 'error';
  result?: unknown;
  errorCode?: ErrorCode;
};

export type MockDeviceOptions = {
  /** 确定性时钟（毫秒）；缺省 `Date.now`。 */
  clock?: () => number;
  /**
   * 确定性睡眠；缺省真实 `setTimeout`。测试里传一个同时推进 `clock` 的函数，
   * `screenshotStable` 的轮询次数与耗时才是可复算的。
   */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  window?: Partial<MockWindowDefinition>;
  frame?: {
    width?: number;
    height?: number;
    mode?: CaptureMode;
    rgb?: readonly [number, number, number];
  };
  /**
   * `screenshotStable` 的假帧序列（RGB）；每次截图取下一项，用尽后停在最后一项。
   * 不传时所有帧都是同一个纯色（画面永远不变）。
   */
  frameSequence?: readonly (readonly [number, number, number])[];
  capabilities?: DeviceCapabilities;
  /** 无验证器时，哪些方式被视为“被游戏接受”（§6.4）。 */
  acceptedModes?: readonly InputMode[];
  faults?: readonly MockFault[];
  verifier?: ProbeVerifier;
  /** 覆盖 `queryWindowState` 的只读字段（用于副作用对比测试）。 */
  windowState?: Partial<Omit<WindowState, 'sampledAt'>>;
  /**
   * 第一次输入发送之后才生效的 `WindowState` 覆盖。
   *
   * 用于复现 `AnchoredTouch` 残留（TRD §6.4 副作用判定）：探测前是基线，
   * 探测点击后窗口被置顶/变透明且没恢复。只写 `windowState` 不够，因为
   * 前后两次采样都会读到同一个覆盖值，对比结果永远是“无变化”。
   */
  windowStateAfterFirstSend?: Partial<Omit<WindowState, 'sampledAt'>>;
};

/** 预设断言求值器：返回固定结果，供探测链测试使用（§6.8）。 */
export class FakeProbeVerifier implements ProbeVerifier {
  readonly calls: {
    assertions: readonly unknown[];
    before: Frame;
    after: Frame;
  }[] = [];

  constructor(
    private readonly outcome: { passed: boolean; results?: AssertionResult[] } = { passed: true },
  ) {}

  async verifyStateChanged(args: {
    assertions: unknown[];
    before: Frame;
    after: Frame;
  }): Promise<{ passed: boolean; results: AssertionResult[] }> {
    this.calls.push(args);
    return { passed: this.outcome.passed, results: this.outcome.results ?? [] };
  }
}

/* ------------------------------------------------------------------ constants */

const PROBE_MODE_ORDER: readonly InputMode[] = [
  'post_message',
  'send_message_with_window_pos',
  'anchored_touch',
  'foreground',
];

const KEYBOARD_CAPABLE: readonly InputMode[] = [
  'post_message',
  'send_message_with_window_pos',
  'foreground',
];

/* -------------------------------------------------------------------- helpers */

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 键排序后的 JSON，用于探测缓存键哈希（§6.1 `cacheKeyHash`）。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry !== undefined) sorted[key] = canonicalize(entry);
    }
    return sorted;
  }
  return value;
}

export function hashProbeCacheKey(key: ProbeCacheKey): string {
  return sha256(Buffer.from(canonicalJson(key), 'utf8'));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'latin1');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, checksum]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 合成一张纯色 PNG（8 位真彩），供确定性帧与内容哈希使用。 */
export function solidPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Buffer {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3;
      raw[offset] = rgb[0];
      raw[offset + 1] = rgb[1];
      raw[offset + 2] = rgb[2];
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function regionToPixels(
  region: { x: number; y: number; width: number; height: number },
  space: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  if (region.x + region.width > 1 || region.y + region.height > 1) {
    throw new CapyAgentError(
      ERROR.CONTRACT_VALIDATION_FAILED,
      'screenshot region exceeds the screenshot space',
    );
  }
  const x0 = Math.floor(region.x * space.width);
  const y0 = Math.floor(region.y * space.height);
  const x1 = Math.min(space.width, Math.ceil((region.x + region.width) * space.width));
  const y1 = Math.min(space.height, Math.ceil((region.y + region.height) * space.height));
  const width = x1 - x0;
  const height = y1 - y0;
  if (width <= 0 || height <= 0) {
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, 'screenshot region is empty');
  }
  return { x: x0, y: y0, width, height };
}

function sameClientArea(a: ClientArea, b: ClientArea): boolean {
  return a.width === b.width && a.height === b.height;
}

function unexpectedWindowChanges(before: WindowState, after: WindowState): string[] {
  const changes: string[] = [];
  if (before.topmost !== after.topmost) changes.push('topmost');
  if (before.zOrderKey !== after.zOrderKey) changes.push('z_order');
  if (before.layered !== after.layered) changes.push('layered');
  if (before.opacity !== after.opacity) changes.push('opacity');
  if (!sameClientArea(before.clientArea, after.clientArea)) changes.push('client_area');
  if (before.minimized !== after.minimized) changes.push('minimized');
  return changes;
}

function toFrameRef(frame: Frame): FrameRef {
  return {
    sha256: frame.contentHash,
    relPath: `mock/frames/${frame.contentHash}.png`,
    width: frame.width,
    height: frame.height,
    space: 'screenshot',
    kind: 'full',
    capturedAt: frame.capturedAt,
  };
}

/* --------------------------------------------------------------------- device */

export class MockDevice implements DevicePort {
  private readonly clock: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly frameSequence: readonly (readonly [number, number, number])[] | undefined;
  private readonly caps: DeviceCapabilities;
  private readonly windowDef: MockWindowDefinition;
  private readonly acceptedModes: Set<InputMode>;
  private readonly verifier: ProbeVerifier | undefined;
  private readonly windowStateOverrides: Partial<Omit<WindowState, 'sampledAt'>>;
  private readonly windowStateAfterFirstSend: Partial<Omit<WindowState, 'sampledAt'>>;
  private readonly faults: MockFault[];
  private readonly calls: MockCall[] = [];
  private readonly cancellation = new AbortController();
  private readonly frame: {
    width: number;
    height: number;
    mode: CaptureMode;
    rgb: [number, number, number];
  };

  private lastCapture: { width: number; height: number } | undefined;
  private lastFrameHash: string | undefined;
  private frameSequenceIndex = 0;
  private cancelled = false;
  private cancelReasonValue: CancelReason | undefined;
  private windowLost = false;
  private sendCount = 0;
  private bindingSeq = 0;
  private callSeq = 0;
  private lastSendAtMs: number | undefined;
  private readonly pressed = new Set<string>();

  constructor(options: MockDeviceOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.sleep =
      options.sleep ?? ((ms, signal) => abortableSleep(ms, signal ?? this.cancellation.signal));
    this.frameSequence = options.frameSequence;
    this.caps = options.capabilities ?? DEFAULT_MOCK_CAPABILITIES;
    this.windowDef = { ...DEFAULT_MOCK_WINDOW, ...options.window };
    this.acceptedModes = new Set(options.acceptedModes ?? ['post_message']);
    this.verifier = options.verifier;
    this.windowStateOverrides = options.windowState ?? {};
    this.windowStateAfterFirstSend = options.windowStateAfterFirstSend ?? {};
    this.faults = [...(options.faults ?? [])];
    this.frame = {
      width: options.frame?.width ?? 960,
      height: options.frame?.height ?? 720,
      mode: options.frame?.mode ?? 'frame_pool',
      rgb: options.frame?.rgb
        ? [options.frame.rgb[0], options.frame.rgb[1], options.frame.rgb[2]]
        : [24, 24, 24],
    };
  }

  /* --------------------------------------------------------------- test hooks */

  get callsLog(): readonly MockCall[] {
    return this.calls;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  get lastCancelReason(): CancelReason | undefined {
    return this.cancelReasonValue;
  }

  /** 已调用底层发送接口的次数（`sent` + `unknown`）。 */
  get dispatchedCount(): number {
    return this.sendCount;
  }

  get lastDispatchAtMs(): number | undefined {
    return this.lastSendAtMs;
  }

  injectFault(fault: MockFault): void {
    this.faults.push(fault);
  }

  markWindowLost(): void {
    this.windowLost = true;
  }

  restoreWindow(): void {
    this.windowLost = false;
  }

  /** 模拟焦点被其他窗口占用，或传回绑定句柄恢复焦点。 */
  setForeground(hwndHex: string): void {
    this.windowDef.foregroundHwndHex = hwndHex;
  }

  setFrameSize(width: number, height: number): void {
    this.frame.width = width;
    this.frame.height = height;
  }

  /* -------------------------------------------------------------------- port */

  capabilities(): DeviceCapabilities {
    const started = this.clock();
    const result = deviceCapabilitiesSchema.parse({
      ...this.caps,
      captureModes: [...this.caps.captureModes],
      inputModes: [...this.caps.inputModes],
      maaFrameworkVersion: { ...this.caps.maaFrameworkVersion },
      binding: { ...this.caps.binding },
    });
    this.record('capabilities', undefined, 'ok', result, started);
    return result;
  }

  async listWindows(filter: WindowFilter): Promise<WindowSummary[]> {
    return this.invoke('listWindows', filter, async () => {
      this.assertNotCancelled();
      const includeMinimized = filter.includeMinimized ?? false;
      if (!this.windowMatches(filter, includeMinimized)) {
        throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches the filter');
      }
      return [windowSummarySchema.parse(this.toSummary())];
    });
  }

  async bind(target: WindowTarget): Promise<WindowBinding> {
    return this.invoke('bind', target, async () => {
      this.assertNotCancelled();
      if (this.windowLost || target.hwndHex !== this.windowDef.hwndHex) {
        throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'target window does not exist');
      }
      const expected = target.expected;
      if (
        expected?.processName !== undefined &&
        expected.processName.toLowerCase() !== this.windowDef.processName.toLowerCase()
      ) {
        throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'process name changed');
      }
      if (expected?.className !== undefined && expected.className !== this.windowDef.className) {
        throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'window class changed');
      }

      this.bindingSeq += 1;
      this.lastFrameHash = undefined;
      this.frameSequenceIndex = 0;
      return windowBindingSchema.parse({
        bindingId: `mock-binding-${this.bindingSeq}`,
        hwndHex: this.windowDef.hwndHex,
        pid: this.windowDef.pid,
        processStartedAt: this.windowDef.processStartedAt,
        title: this.windowDef.title,
        className: this.windowDef.className,
        processName: this.windowDef.processName,
        exeIdentity: { pathStem: this.windowDef.processName },
        clientArea: { ...this.windowDef.clientArea },
        dpi: this.windowDef.dpi,
        windowMode: this.windowDef.windowMode,
        minimized: this.windowDef.minimized,
        monitor: {
          bounds: { ...this.windowDef.monitor.bounds },
          primary: this.windowDef.monitor.primary,
        },
        boundAt: this.nowIso(),
      });
    });
  }

  async screenshot(opts: ScreenshotOptions = {}): Promise<Frame> {
    return this.invoke('screenshot', opts, async () => {
      this.assertNotCancelled();
      this.assertWindow();
      if (opts.signal?.aborted) {
        throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'screenshot aborted');
      }

      const fault = this.consumeFault('screenshot');
      if (fault?.type === 'timeout') {
        throw new CapyAgentError(ERROR.DEVICE_TIMEOUT, fault.message ?? 'screenshot timed out');
      }
      if (fault?.type === 'error') {
        throw new CapyAgentError(
          fault.code ?? ERROR.DEVICE_CAPTURE_FAILED,
          fault.message ?? 'screenshot failed',
          fault.detail !== undefined ? { detail: fault.detail } : {},
        );
      }

      const started = this.clock();
      const full = { width: this.frame.width, height: this.frame.height };
      const box = opts.region
        ? regionToPixels(opts.region, full)
        : { x: 0, y: 0, width: full.width, height: full.height };
      const data = solidPng(box.width, box.height, this.nextFrameRgb());
      const contentHash = sha256(data);
      rememberFrameDigest(data, contentHash);
      const frame = frameSchema.parse({
        data,
        mime: 'image/png',
        width: box.width,
        height: box.height,
        space: 'screenshot',
        mode: opts.mode ?? this.frame.mode,
        capturedAt: this.nowIso(),
        captureMs: Math.max(0, this.clock() - started),
        contentHash,
      });
      this.lastCapture = { width: full.width, height: full.height };
      this.lastFrameHash = frame.contentHash;
      return frame;
    });
  }

  async screenshotStable(opts: StableScreenshotOptions = {}): Promise<StableFrame> {
    return this.invoke('screenshotStable', opts, async () => {
      this.assertNotCancelled();
      this.assertWindow();
      const parsed = stableScreenshotOptionsSchema.parse(opts);
      const signal =
        parsed.signal === undefined
          ? this.cancellation.signal
          : AbortSignal.any([parsed.signal, this.cancellation.signal]);
      if (signal.aborted) {
        throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'screenshotStable aborted');
      }
      return captureStableFrame({
        capture: () => this.screenshot({ signal }),
        wait: (ms) => this.sleep(ms, signal),
        now: this.clock,
        ...(parsed.since !== undefined
          ? { referenceHash: parsed.since.sha256 }
          : this.lastFrameHash !== undefined
            ? { referenceHash: this.lastFrameHash }
            : {}),
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
        ...(parsed.pollIntervalMs !== undefined ? { pollIntervalMs: parsed.pollIntervalMs } : {}),
      });
    });
  }

  async click(point: { x: number; y: number }, opts: InputOptions): Promise<InputDispatchResult> {
    return this.invoke('click', { point, opts }, async () => {
      this.assertNotCancelled();
      const blocked = this.blockedInput(opts.mode);
      if (blocked !== undefined) return blocked;
      this.assertInputAllowed(opts);
      this.assertCapture();

      const started = this.clock();
      const px = this.mapPoint(point);
      const fault = this.consumeFault('click');
      if (fault?.type === 'reject') {
        throw new CapyAgentError(
          ERROR.DEVICE_INPUT_UNAVAILABLE,
          fault.message ?? 'input method rejected by the target',
        );
      }
      if (fault?.type === 'timeout_before_send') {
        return this.dispatchResult(opts.mode, false, 'not_sent', started, px, ERROR.DEVICE_TIMEOUT);
      }
      if (fault?.type === 'timeout_after_send') {
        this.recordSend();
        return this.dispatchResult(opts.mode, true, 'unknown', started, px, ERROR.DEVICE_TIMEOUT);
      }
      if (fault?.type === 'unknown') {
        this.recordSend();
        return this.dispatchResult(opts.mode, true, 'unknown', started, px);
      }
      if (fault !== undefined) {
        throw new Error(`fault ${fault.type} does not apply to click`);
      }

      this.recordSend();
      return this.dispatchResult(opts.mode, true, 'sent', started, px);
    });
  }

  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    opts: DragOptions,
  ): Promise<InputDispatchResult> {
    return this.invoke('drag', { from, to, opts }, async () => {
      this.assertNotCancelled();
      const blocked = this.blockedInput(opts.mode);
      if (blocked !== undefined) return blocked;
      this.assertInputAllowed(opts);
      this.assertCapture();

      const started = this.clock();
      const px = this.mapPoint(from);
      const fault = this.consumeFault('drag');
      if (fault?.type === 'reject') {
        throw new CapyAgentError(
          ERROR.DEVICE_INPUT_UNAVAILABLE,
          fault.message ?? 'drag rejected by the target',
        );
      }
      if (fault?.type === 'timeout_before_send') {
        return this.dispatchResult(opts.mode, false, 'not_sent', started, px, ERROR.DEVICE_TIMEOUT);
      }
      if (fault?.type === 'timeout_after_send') {
        this.recordSend();
        return this.dispatchResult(opts.mode, true, 'unknown', started, px, ERROR.DEVICE_TIMEOUT);
      }
      if (fault?.type === 'unknown') {
        this.recordSend();
        return this.dispatchResult(opts.mode, true, 'unknown', started, px);
      }
      if (fault !== undefined) {
        throw new Error(`fault ${fault.type} does not apply to drag`);
      }

      // 拖拽把终点也记进调用日志，便于断言路径。
      this.mapPoint(to);
      this.recordSend();
      return this.dispatchResult(opts.mode, true, 'sent', started, px);
    });
  }

  async key(keys: string[], opts: InputOptions): Promise<InputDispatchResult> {
    return this.invoke('key', { keys, opts }, async () => {
      this.assertNotCancelled();
      if (keys.length === 0 || keys.some((value) => value.length === 0)) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'key() needs at least one key');
      }
      const blocked = this.blockedInput(opts.mode);
      if (blocked !== undefined) return blocked;
      this.assertInputAllowed(opts);
      this.assertCapture();

      const started = this.clock();
      const fault = this.consumeFault('key');
      if (fault?.type === 'reject') {
        throw new CapyAgentError(
          ERROR.DEVICE_INPUT_UNAVAILABLE,
          fault.message ?? 'input method rejected by the target',
        );
      }
      if (fault?.type === 'timeout_before_send') {
        return this.dispatchResult(opts.mode, false, 'not_sent', started);
      }
      if (fault?.type === 'timeout_after_send') {
        this.recordSend();
        return this.dispatchResult(
          opts.mode,
          true,
          'unknown',
          started,
          undefined,
          ERROR.DEVICE_TIMEOUT,
        );
      }
      if (fault?.type === 'unknown') {
        this.recordSend();
        return this.dispatchResult(opts.mode, true, 'unknown', started);
      }
      if (fault !== undefined) {
        throw new Error(`fault ${fault.type} does not apply to key`);
      }

      this.recordSend();
      return this.dispatchResult(opts.mode, true, 'sent', started);
    });
  }

  /** Contract-test seam: keys currently left pressed after hold/chord finished. */
  pressedKeys(): string[] {
    return [...this.pressed].sort();
  }

  async hold(key: string, durationMs: number, opts: InputOptions): Promise<InputDispatchResult> {
    return this.invoke('hold', { key, durationMs, opts }, async () => {
      this.assertNotCancelled();
      if (durationMs <= 0 || durationMs > 10_000) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'hold durationMs out of range');
      }
      const blocked = this.blockedInput(opts.mode);
      if (blocked !== undefined) return blocked;
      this.assertInputAllowed(opts);
      this.assertCapture();
      const started = this.clock();
      const combined = opts.signal
        ? AbortSignal.any([opts.signal, this.cancellation.signal])
        : this.cancellation.signal;
      this.pressed.add(key);
      try {
        await this.sleep(durationMs, combined);
      } finally {
        this.pressed.delete(key);
      }
      this.recordSend();
      return this.dispatchResult(opts.mode, true, 'sent', started);
    });
  }

  async chord(keys: string[], opts: InputOptions): Promise<InputDispatchResult> {
    return this.invoke('chord', { keys, opts }, async () => {
      this.assertNotCancelled();
      if (keys.length < 2 || keys.some((value) => value.length === 0)) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'chord() needs at least two keys');
      }
      const blocked = this.blockedInput(opts.mode);
      if (blocked !== undefined) return blocked;
      this.assertInputAllowed(opts);
      this.assertCapture();
      const started = this.clock();
      for (const key of keys) this.pressed.add(key);
      try {
        // Hold all keys briefly, then release all in finally (no residual keys).
      } finally {
        for (const key of [...keys].reverse()) this.pressed.delete(key);
      }
      this.recordSend();
      return this.dispatchResult(opts.mode, true, 'sent', started);
    });
  }

  async move(delta: { dx: number; dy: number }, opts: InputOptions): Promise<InputDispatchResult> {
    return this.invoke('move', { delta, opts }, async () => {
      this.assertNotCancelled();
      if (delta.dx === 0 && delta.dy === 0) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'move needs a non-zero delta');
      }
      const blocked = this.blockedInput(opts.mode);
      if (blocked !== undefined) return blocked;
      this.assertInputAllowed(opts);
      this.assertCapture();
      const started = this.clock();
      this.recordSend();
      return this.dispatchResult(opts.mode, true, 'sent', started);
    });
  }

  async wheel(delta: { dx: number; dy: number }, opts: InputOptions): Promise<InputDispatchResult> {
    return this.invoke('wheel', { delta, opts }, async () => {
      this.assertNotCancelled();
      if (delta.dx === 0 && delta.dy === 0) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'wheel needs a non-zero delta');
      }
      const blocked = this.blockedInput(opts.mode);
      if (blocked !== undefined) return blocked;
      this.assertInputAllowed(opts);
      this.assertCapture();
      const started = this.clock();
      this.recordSend();
      return this.dispatchResult(opts.mode, true, 'sent', started);
    });
  }

  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    return this.invoke('wait', { ms }, async () => {
      this.assertNotCancelled();
      if (!Number.isFinite(ms) || ms < 0) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          'wait() needs a non-negative duration',
        );
      }
      const combined = signal
        ? AbortSignal.any([signal, this.cancellation.signal])
        : this.cancellation.signal;
      await this.sleep(ms, combined);
    });
  }

  async queryWindowState(): Promise<WindowState> {
    return this.invoke('queryWindowState', undefined, async () => {
      this.assertNotCancelled();
      this.assertWindow();
      return windowStateSchema.parse({
        windowExists: true,
        minimized: this.windowDef.minimized,
        foregroundHwndHex: this.windowDef.foregroundHwndHex ?? this.windowDef.hwndHex,
        topmost: false,
        zOrderKey: `z0:${this.windowDef.hwndHex}`,
        layered: false,
        opacity: null,
        cursor: { x: 0, y: 0 },
        clientArea: { ...this.windowDef.clientArea },
        dpi: this.windowDef.dpi,
        sampledAt: this.nowIso(),
        ...this.windowStateOverrides,
        ...(this.sendCount > 0 ? this.windowStateAfterFirstSend : {}),
      });
    });
  }

  async probeInput(plan: ProbePlan, signal?: AbortSignal): Promise<InputProbeResult> {
    return this.invoke('probeInput', plan, async () => {
      this.assertNotCancelled();
      this.assertWindow();
      const cacheKeyHash = hashProbeCacheKey(plan.cacheKey);

      if (plan.target === undefined) {
        return inputProbeResultSchema.parse({
          status: 'unverified',
          inputMode: 'unverified',
          keyMode: 'unverified',
          captureMode: this.frame.mode,
          cacheHit: false,
          cacheKeyHash,
          anchoredTouch: this.anchoredTouchOutcome(),
          attempts: [],
          decidedAt: this.nowIso(),
        });
      }

      try {
        return await this.performProbe(plan, plan.target, cacheKeyHash, signal);
      } catch (error) {
        if (
          error instanceof CapyAgentError &&
          (error.code === ERROR.DEVICE_CANCELLED || error.code === ERROR.DEVICE_PROBE_FAILED)
        ) {
          throw error;
        }
        throw new CapyAgentError(ERROR.DEVICE_PROBE_FAILED, 'probe failed', { cause: error });
      }
    });
  }

  private async performProbe(
    plan: ProbePlan,
    target: ProbeTarget,
    cacheKeyHash: string,
    signal?: AbortSignal,
  ): Promise<InputProbeResult> {
    const beforeFrame = await this.screenshot(signal !== undefined ? { signal } : {});
    const beforeWindow = await this.queryWindowState();
    const attempts: ProbeAttempt[] = [];
    let lastAfter: { frame: Frame; window: WindowState } | undefined;

    for (const mode of this.probeModes(plan)) {
      this.assertNotCancelled();
      if (signal?.aborted) {
        throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'probe aborted');
      }

      const opts: InputOptions =
        mode === 'foreground'
          ? {
              mode,
              foregroundConsent: { grantedAt: this.nowIso(), scope: 'mock-probe' },
            }
          : { mode };

      let outcome: InputOutcome = 'not_sent';
      let errorCode: ErrorCode | undefined;
      try {
        const result = await this.click(target.point, opts);
        outcome = result.outcome;
        errorCode = result.errorCode;
      } catch (error) {
        if (!(error instanceof CapyAgentError)) throw error;
        errorCode = error.code;
        if (error.code === ERROR.DEVICE_CANCELLED) throw error;
      }

      let stateChanged = false;
      if (outcome === 'sent') {
        const afterFrame = await this.screenshotStable({
          since: toFrameRef(beforeFrame),
          ...(signal !== undefined ? { signal } : {}),
        });
        const afterWindow = await this.queryWindowState();
        lastAfter = { frame: afterFrame, window: afterWindow };
        if (this.verifier !== undefined) {
          const verdict = await this.verifier.verifyStateChanged({
            assertions: target.expectChange,
            before: beforeFrame,
            after: afterFrame,
          });
          stateChanged = verdict.passed;
        } else {
          stateChanged = this.acceptedModes.has(mode);
        }
      }

      const after = lastAfter;
      const attempt: ProbeAttempt = {
        mode,
        accepted: stateChanged,
        stateChanged,
        foregroundChanged:
          after !== undefined && after.window.foregroundHwndHex !== beforeWindow.foregroundHwndHex,
        cursorMoved:
          after !== undefined &&
          (after.window.cursor.x !== beforeWindow.cursor.x ||
            after.window.cursor.y !== beforeWindow.cursor.y),
        unexpectedWindowChanges:
          after !== undefined ? unexpectedWindowChanges(beforeWindow, after.window) : [],
        ...(errorCode !== undefined ? { errorCode } : {}),
      };
      attempts.push(attempt);

      if (stateChanged && after !== undefined) {
        const recovery = await recoverProbeTarget({
          recover: target.recover,
          inputMode: mode,
          keyMode: KEYBOARD_CAPABLE.includes(mode) ? mode : 'unverified',
          after: toFrameRef(after.frame),
          ports: {
            click: (point, opts) => this.click(point, opts),
            key: (keys, opts) => this.key(keys, opts),
            screenshotStable: (opts) => this.screenshotStable(opts),
            nowIso: () => this.nowIso(),
            clock: this.clock,
          },
          ...(signal !== undefined ? { signal } : {}),
        });
        return inputProbeResultSchema.parse({
          status: 'verified',
          inputMode: mode,
          keyMode: KEYBOARD_CAPABLE.includes(mode) ? mode : 'unverified',
          captureMode: after.frame.mode,
          cacheHit: false,
          cacheKeyHash,
          anchoredTouch: mode === 'anchored_touch' ? 'verified' : this.anchoredTouchOutcome(),
          attempts,
          before: { frame: toFrameRef(beforeFrame), window: beforeWindow },
          after: { frame: toFrameRef(after.frame), window: after.window },
          recovery,
          decidedAt: this.nowIso(),
        });
      }
    }

    return inputProbeResultSchema.parse({
      status: 'no_accepted_mode',
      inputMode: 'unverified',
      keyMode: 'unverified',
      captureMode: lastAfter?.frame.mode ?? this.frame.mode,
      cacheHit: false,
      cacheKeyHash,
      anchoredTouch: this.anchoredTouchOutcome(),
      attempts,
      before: { frame: toFrameRef(beforeFrame), window: beforeWindow },
      ...(lastAfter !== undefined
        ? { after: { frame: toFrameRef(lastAfter.frame), window: lastAfter.window } }
        : {}),
      decidedAt: this.nowIso(),
    });
  }

  cancel(reason: CancelReason): void {
    const started = this.clock();
    this.cancelled = true;
    this.cancelReasonValue = reason;
    this.cancellation.abort();
    this.record('cancel', { reason }, 'ok', undefined, started);
  }

  /* ---------------------------------------------------------------- internals */

  private async invoke<T>(method: MockMethod, args: unknown, body: () => Promise<T>): Promise<T> {
    const started = this.clock();
    try {
      const result = await body();
      this.record(method, args, 'ok', result, started);
      return result;
    } catch (error) {
      const code = error instanceof CapyAgentError ? error.code : undefined;
      this.record(method, args, 'error', undefined, started, code);
      throw error;
    }
  }

  private record(
    method: MockMethod,
    args: unknown,
    outcome: 'ok' | 'error',
    result: unknown,
    started: number,
    errorCode?: ErrorCode,
  ): void {
    this.callSeq += 1;
    const call: MockCall = {
      seq: this.callSeq,
      method,
      at: this.nowIso(),
      durationMs: Math.max(0, this.clock() - started),
      args,
      outcome,
    };
    if (result !== undefined) call.result = result;
    if (errorCode !== undefined) call.errorCode = errorCode;
    this.calls.push(call);
  }

  private nowIso(): string {
    return new Date(this.clock()).toISOString();
  }

  private assertNotCancelled(): void {
    if (this.cancelled) {
      throw new CapyAgentError(
        ERROR.DEVICE_CANCELLED,
        `device cancelled (${this.cancelReasonValue ?? 'unknown'})`,
      );
    }
  }

  private assertWindow(): void {
    if (this.windowLost) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, 'bound window no longer exists');
    }
  }

  /**
   * 发送前的目标检查（§6.4、Issue #94）：丢失/最小化/前台焦点不匹配都确定未发送。
   * 后台投递方式不检查焦点，避免把已送达误报为 `not_sent`。
   */
  private blockedInput(mode: InputMode): InputDispatchResult | undefined {
    let errorCode: ErrorCode | undefined;
    if (this.windowLost) {
      errorCode = ERROR.DEVICE_WINDOW_LOST;
    } else if (this.windowDef.minimized) {
      errorCode = ERROR.DEVICE_INPUT_UNAVAILABLE;
    } else if (
      mode === 'foreground' &&
      (this.windowDef.foregroundHwndHex ?? this.windowDef.hwndHex).toLowerCase() !==
        this.windowDef.hwndHex.toLowerCase()
    ) {
      errorCode = ERROR.DEVICE_INPUT_UNAVAILABLE;
    }
    if (errorCode === undefined) return undefined;
    return this.dispatchResult(mode, false, 'not_sent', this.clock(), undefined, errorCode);
  }

  private assertInputAllowed(opts: InputOptions): void {
    if (opts.signal?.aborted) {
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'input aborted before dispatch');
    }
    if (!this.caps.inputModes.includes(opts.mode)) {
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        `input mode ${opts.mode} is not exposed by the binding layer`,
      );
    }
    if (opts.mode === 'anchored_touch' && this.caps.anchoredTouchAvailability !== 'available') {
      throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'anchored_touch is unavailable');
    }
    if (opts.mode === 'foreground' && opts.foregroundConsent === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
        'foreground input needs explicit consent for this run',
      );
    }
  }

  private assertCapture(): void {
    if (this.lastCapture === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
        'no screenshot yet; observe before acting',
        { detail: 'frame_size_changed' },
      );
    }
    if (
      this.lastCapture.width !== this.frame.width ||
      this.lastCapture.height !== this.frame.height
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
        'frame size changed since the last screenshot',
        { detail: 'frame_size_changed' },
      );
    }
  }

  private nextFrameRgb(): readonly [number, number, number] {
    if (this.frameSequence === undefined || this.frameSequence.length === 0) return this.frame.rgb;
    const index = Math.min(this.frameSequenceIndex, this.frameSequence.length - 1);
    this.frameSequenceIndex += 1;
    return this.frameSequence[index] ?? this.frame.rgb;
  }

  private mapPoint(point: { x: number; y: number }): { x: number; y: number } {
    if (
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y) ||
      point.x < 0 ||
      point.x > 1 ||
      point.y < 0 ||
      point.y > 1
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS,
        `relative point (${point.x}, ${point.y}) is outside 0-1`,
      );
    }
    return {
      x: Math.round(point.x * this.frame.width),
      y: Math.round(point.y * this.frame.height),
    };
  }

  private dispatchResult(
    mode: InputMode,
    dispatched: boolean,
    outcome: InputOutcome,
    started: number,
    point?: { x: number; y: number },
    errorCode?: ErrorCode,
  ): InputDispatchResult {
    const result: InputDispatchResult = {
      mode,
      dispatched,
      outcome,
      at: this.nowIso(),
      dispatchMs: Math.max(0, this.clock() - started),
    };
    if (point !== undefined) result.point = point;
    if (errorCode !== undefined) result.errorCode = errorCode;
    return inputDispatchResultSchema.parse(result);
  }

  private recordSend(): void {
    this.sendCount += 1;
    this.lastSendAtMs = this.clock();
  }

  private consumeFault(method: 'screenshot' | 'click' | 'key' | 'drag'): MockFault | undefined {
    const index = this.faults.findIndex((fault) => fault.method === method);
    if (index === -1) return undefined;
    const [fault] = this.faults.splice(index, 1);
    return fault;
  }

  private windowMatches(filter: WindowFilter, includeMinimized: boolean): boolean {
    if (this.windowLost) return false;
    if (this.windowDef.minimized && !includeMinimized) return false;
    if (
      filter.processName !== undefined &&
      filter.processName.toLowerCase() !== this.windowDef.processName.toLowerCase()
    ) {
      return false;
    }
    if (filter.className !== undefined && filter.className !== this.windowDef.className) {
      return false;
    }
    return true;
  }

  private toSummary(): WindowSummary {
    return {
      hwndHex: this.windowDef.hwndHex,
      pid: this.windowDef.pid,
      title: this.windowDef.title,
      className: this.windowDef.className,
      processName: this.windowDef.processName,
      clientArea: { ...this.windowDef.clientArea },
      dpi: this.windowDef.dpi,
      minimized: this.windowDef.minimized,
    };
  }

  private probeModes(plan: ProbePlan): InputMode[] {
    return (plan.modes ?? PROBE_MODE_ORDER).filter((mode) => {
      if (!this.caps.inputModes.includes(mode)) return false;
      if (mode === 'anchored_touch' && this.caps.anchoredTouchAvailability !== 'available') {
        return false;
      }
      if (mode === 'foreground' && !plan.allowForeground) return false;
      return true;
    });
  }

  private anchoredTouchOutcome(): 'verified' | 'unavailable' | 'disabled' {
    return this.caps.anchoredTouchAvailability === 'unavailable' ? 'unavailable' : 'disabled';
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new CapyAgentError(ERROR.DEVICE_CANCELLED, 'wait aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CapyAgentError(ERROR.DEVICE_CANCELLED, 'wait aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
