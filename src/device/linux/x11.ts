import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Region, RelPoint } from '../../contracts/common.js';
import type {
  CancelReason,
  DevicePort,
  DragOptions,
  Frame,
  InputAxis,
  InputDispatchResult,
  InputOptions,
  InputProbeResult,
  LinuxDeviceCapabilities,
  LinuxEnvFingerprint,
  MouseButton,
  ProbePlan,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
  WindowFilter,
  WindowState,
  WindowSummary,
  WindowTarget,
} from '../../contracts/device.js';
import { CapyAgentError, ERROR, type ErrorCode } from '../../contracts/errors.js';
import type { GameProfileRef } from '../../contracts/game.js';
import {
  type NativeResult,
  nativeEnv,
  startNative,
  X11_OUTPUT_LIMIT,
  x11HelperPath,
} from './native-run.js';
import { detectLinuxDisplay } from './portal.js';
import { displayDesktopLabel } from './targets.js';

const BINDING = { package: 'capyagent-x11', version: '2' };
const MODE = 'x11_xgetimage';
export const FRAME_MAX_AGE_MS = 2000;
const MAX_SCREENSHOT_MS = 2400;
const BUTTON = { left: 1, middle: 2, right: 3 } as const;
const KEYS: Readonly<Record<string, string>> = {
  Enter: 'Return',
  Esc: 'Escape',
  Ctrl: 'Control_L',
  Control: 'Control_L',
  Alt: 'Alt_L',
  Shift: 'Shift_L',
  Meta: 'Super_L',
  Super: 'Super_L',
  Space: 'space',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Backspace: 'BackSpace',
};

const nativeErrors: Readonly<Record<string, [ErrorCode, string]>> = {
  display: [ERROR.ENVIRONMENT_UNSUPPORTED, '无法连接本地 X11 会话，请检查 DISPLAY 和当前用户授权'],
  xres: [ERROR.ENVIRONMENT_UNSUPPORTED, 'X11 服务缺少 X-Resource，不能验证窗口拥有者'],
  xtest: [ERROR.DEVICE_INPUT_UNAVAILABLE, '本地 X11 服务未开放 XTEST 输入'],
  xi: [ERROR.ENVIRONMENT_UNSUPPORTED, '录制需要 XInput2 和 libXi.so.6'],
  focus: [ERROR.DEVICE_FOREGROUND_NOT_ALLOWED, '目标已离开前台；不会自动切换焦点'],
  window: [ERROR.DEVICE_WINDOW_LOST, '找不到可核实身份的目标窗口'],
  identity: [ERROR.DEVICE_BINDING_MISMATCH, '窗口 PID 或可执行文件已变化，请重新绑定'],
  geometry: [ERROR.DEVICE_GEOMETRY_UNSUPPORTED, '窗口位置、尺寸或可见区域已变化，请重新绑定'],
  occluded: [ERROR.DEVICE_CAPTURE_FAILED, '目标区域被遮挡或无法可靠映射到客户端'],
  busy: [ERROR.DEVICE_INPUT_UNAVAILABLE, '检测到其他鼠键输入，已停止发送'],
  key: [ERROR.DEVICE_INPUT_UNAVAILABLE, '当前 X11 键盘布局没有可用的基础按键映射'],
  release: [ERROR.DEVICE_INPUT_UNAVAILABLE, '无法确认释放已按下的输入，当前回合禁止继续输入'],
  record_changed: [ERROR.DEVICE_BINDING_MISMATCH, '录制期间窗口几何、身份或焦点已变化'],
  record_limit: [ERROR.DEVICE_CAPTURE_FAILED, '鼠标录制事件超出安全上限，不能用于复演'],
  record_unavailable: [ERROR.ENVIRONMENT_UNSUPPORTED, '无法为目标窗口建立受限的鼠标录制'],
  record_no_pointer: [
    ERROR.ENVIRONMENT_UNSUPPORTED,
    '当前 X11 会话没有可核实来源的物理鼠标，未开始录制',
  ],
  argument: [ERROR.CONTRACT_PARAM_INVALID, 'X11 不支持请求的手势或参数超出限制'],
};

function nativeError(result: NativeResult): CapyAgentError {
  if (result.spawnError)
    return new CapyAgentError(
      ERROR.DEVICE_HOST_START_FAILED,
      '找不到可运行的 capyagent-x11 辅助程序，请核对 Linux 安装',
    );
  if (result.aborted || result.stderr === 'cancelled')
    return new CapyAgentError(ERROR.DEVICE_CANCELLED, 'X11 操作已取消或超时');
  const [code, message] = nativeErrors[result.stderr] ?? [
    ERROR.DEVICE_CAPTURE_FAILED,
    'X11 操作未返回可验证的结果',
  ];
  return new CapyAgentError(code, message, {
    detail: `x11_${result.stderr in nativeErrors ? result.stderr : 'transport'}`,
  });
}

export function x11DisplayName(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (detectLinuxDisplay(env) !== 'x11') return undefined;
  const parts = /^:(\d{1,5})(?:\.(\d{1,3}))?$/.exec(env.DISPLAY ?? '');
  return parts ? `:${Number(parts[1])}.${Number(parts[2] ?? 0)}` : undefined;
}

function clean(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
}

export type X11Window = {
  summary: WindowSummary;
  executablePath: string;
  processStartedAt: string;
  screen: { width: number; height: number };
  x: number;
  y: number;
  nativeIdentity: readonly string[];
};

function parseWindow(line: string): X11Window {
  const fields = line.split('\t');
  const [
    hwndHex,
    pid,
    start,
    dev,
    ino,
    xs,
    ys,
    ws,
    hs,
    hres,
    vres,
    ds,
    layout,
    epoch,
    exe,
    cls,
    title,
  ] = fields;
  const [x, y, width, height, screenWidth, screenHeight, dpi, epochMs, numericPid] = [
    xs,
    ys,
    ws,
    hs,
    hres,
    vres,
    ds,
    epoch,
    pid,
  ].map(Number) as [number, number, number, number, number, number, number, number, number];
  if (
    fields.length !== 17 ||
    hwndHex === undefined ||
    !/^0x[0-9a-f]+$/.test(hwndHex) ||
    layout === undefined ||
    !/^\d+$/.test(layout) ||
    ![pid, start, dev, ino, epoch, ws, hs, hres, vres, ds].every(
      (n) => n !== undefined && /^\d+$/.test(n),
    ) ||
    ![x, y, width, height, screenWidth, screenHeight, dpi, epochMs, numericPid].every(
      Number.isSafeInteger,
    ) ||
    width < 1 ||
    height < 1 ||
    screenWidth < 1 ||
    screenHeight < 1 ||
    dpi < 1 ||
    numericPid < 2 ||
    exe === undefined ||
    cls === undefined ||
    title === undefined ||
    ![exe, cls, title].every((s) => /^(?:[0-9a-f]{2})*$/.test(s))
  ) {
    throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'X11 窗口身份记录无效');
  }
  const executablePath = Buffer.from(exe, 'hex').toString('utf8');
  if (!executablePath.startsWith('/') || executablePath.includes('\ufffd')) {
    throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'X11 窗口的可执行路径无法核实');
  }
  const processName = displayDesktopLabel(basename(executablePath)) || 'X11';
  return {
    summary: {
      hwndHex,
      pid: numericPid,
      processName,
      className: clean(Buffer.from(cls, 'hex').toString()) || processName,
      title: clean(Buffer.from(title, 'hex').toString()),
      clientArea: { width, height },
      dpi,
      minimized: false,
    },
    executablePath,
    processStartedAt: new Date(epochMs).toISOString(),
    screen: { width: screenWidth, height: screenHeight },
    x,
    y,
    nativeIdentity: fields.slice(0, 13),
  };
}

export type LinuxX11Options = {
  env?: NodeJS.ProcessEnv;
  helperPath?: string;
  /** Returns the expiry of the live foreground write permit for this binding. */
  inputPermit?: (binding: WindowBinding) => number | undefined;
};

type Current = { window: X11Window; binding: WindowBinding; profile: GameProfileRef };

export class LinuxX11Device implements DevicePort {
  readonly display: string | undefined;
  readonly desktopId: string;
  private readonly helper: string;
  private readonly env: Record<string, string>;
  private readonly lifetime = new AbortController();
  private readonly permit: LinuxX11Options['inputPermit'];
  private current: Current | undefined;
  private fullFrame: { at: number; clock: number; frame: Frame } | undefined;
  private observationEpoch = 0;
  private transport: { xtest: boolean; recording: boolean } | undefined;
  private active: { abort: () => void; finished: Promise<void> } | undefined;
  private writeDisabled = false;

  constructor(options: LinuxX11Options = {}) {
    const env = options.env ?? process.env;
    this.display = x11DisplayName(env);
    this.env = nativeEnv(env, this.display);
    this.desktopId = `x11${this.display ?? ':unavailable'}`;
    this.helper = options.helperPath ?? x11HelperPath;
    this.permit = options.inputPermit;
  }

  capabilities(): LinuxDeviceCapabilities {
    return {
      platform: 'linux',
      backend: 'x11',
      captureModes: this.transport === undefined ? [] : [MODE],
      inputModes: this.transport?.xtest && !this.writeDisabled ? ['foreground'] : [],
      binding: BINDING,
    };
  }

  private session(): void {
    if (this.display === undefined)
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        '没有可用的本地 X11 会话；Wayland 不会回退到 XWayland',
        { detail: 'x11_session_unavailable' },
      );
    if (this.lifetime.signal.aborted)
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'X11 回合已结束');
  }

  private signal(signal?: AbortSignal): AbortSignal {
    return signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([this.lifetime.signal, signal]);
  }

  private async run(
    args: readonly string[],
    signal?: AbortSignal,
    timeoutMs = MAX_SCREENSHOT_MS,
    limit = 4 * 1024 * 1024,
  ): Promise<Buffer<ArrayBuffer>> {
    this.session();
    const result = await startNative(this.helper, args, {
      env: this.env,
      timeoutMs,
      signal: this.signal(signal),
      limit,
    }).done;
    if (result.code !== 0 || result.aborted) throw nativeError(result);
    return result.stdout;
  }

  async probeTransport(signal?: AbortSignal): Promise<{ xtest: boolean; recording: boolean }> {
    const [xtest, recording] = (await this.run(['probe'], signal)).toString().trim().split('\t');
    this.transport = { xtest: xtest === '1', recording: recording === '1' };
    return this.transport;
  }

  async windows(signal?: AbortSignal): Promise<X11Window[]> {
    const result = (await this.run(['list'], signal)).toString().replace(/\n$/, '');
    if (result === '') return [];
    const windows = new Map<string, X11Window>();
    for (const row of result.split('\n')) {
      const window = parseWindow(row);
      windows.set(window.summary.hwndHex, window);
    }
    return [...windows.values()];
  }

  async listWindows(filter: WindowFilter): Promise<WindowSummary[]> {
    return (await this.windows())
      .map(({ summary }) => summary)
      .filter(
        (win) =>
          (filter.processName === undefined || win.processName === filter.processName) &&
          (filter.className === undefined || win.className === filter.className),
      );
  }

  async describe(xid: string, signal?: AbortSignal): Promise<X11Window> {
    if (!/^0x[0-9a-f]+$/i.test(xid))
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, '无效的 X11 窗口标识');
    return parseWindow((await this.run(['describe', xid], signal)).toString().replace(/\n$/, ''));
  }

  async currentForeground(): Promise<string | null> {
    const xid = (await this.run(['foreground'])).toString().trim();
    return /^0x[0-9a-f]+$/.test(xid) ? xid : null;
  }

  async bind(
    target: WindowTarget,
    options: { expectedWindow?: X11Window; signal?: AbortSignal } = {},
  ): Promise<WindowBinding> {
    await this.drain();
    const window = await this.describe(target.hwndHex, options.signal);
    const expected = options.expectedWindow;
    if (
      (target.expected?.processName !== undefined &&
        target.expected.processName !== window.summary.processName) ||
      (target.expected?.className !== undefined &&
        target.expected.className !== window.summary.className) ||
      (expected !== undefined &&
        (expected.executablePath !== window.executablePath ||
          window.nativeIdentity.some((part, i) => part !== expected.nativeIdentity[i])))
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        '确认期间 X11 窗口身份、位置或显示配置已变化，请重新选择',
      );
    }
    const profile = target.gameProfileRef;
    const binding: WindowBinding = {
      ...window.summary,
      bindingId: randomUUID(),
      processStartedAt: window.processStartedAt,
      exeIdentity: { pathStem: window.summary.processName },
      windowMode:
        window.x === 0 &&
        window.y === 0 &&
        window.summary.clientArea.width === window.screen.width &&
        window.summary.clientArea.height === window.screen.height
          ? 'borderless'
          : 'windowed',
      boundAt: new Date().toISOString(),
    };
    this.fullFrame = undefined;
    this.current = { window, binding, profile };
    return binding;
  }

  private bound(): Current {
    this.session();
    if (this.current === undefined)
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, '尚未绑定 X11 窗口');
    return this.current;
  }

  get activeBinding(): WindowBinding | undefined {
    return this.current?.binding;
  }

  assertActiveBinding(binding: WindowBinding): void {
    if (this.bound().binding.bindingId !== binding.bindingId)
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        '请求的租约未绑定当前 X11 窗口，请重新获取目标',
      );
  }

  unbind(xid?: string): void {
    if (xid !== undefined && this.current?.binding.hwndHex !== xid) return;
    this.current = undefined;
    this.fullFrame = undefined;
  }

  async screenshot(opts: ScreenshotOptions & { foreground?: boolean } = {}): Promise<Frame> {
    if (opts.mode !== undefined && opts.mode !== MODE)
      throw new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'X11 不支持所请求的截图方式');
    const current = this.bound();
    if (opts.foreground && this.permittedUntil(current) <= Date.now()) {
      throw new CapyAgentError(ERROR.DEVICE_FOREGROUND_NOT_ALLOWED, '当前窗口没有有效的前台写租约');
    }
    const { width, height } = current.binding.clientArea;
    const crop = clipRegion(opts.region, width, height);
    const clock = performance.now(),
      at = Date.now(),
      epoch = this.observationEpoch;
    const data = await this.run(
      [
        'capture',
        ...current.window.nativeIdentity,
        ...crop.map(String),
        opts.foreground ? '1' : '0',
      ],
      opts.signal,
      Math.min(opts.timeoutMs ?? MAX_SCREENSHOT_MS, MAX_SCREENSHOT_MS),
      X11_OUTPUT_LIMIT,
    ).catch((error: unknown) => {
      if (this.current === current) this.fullFrame = undefined;
      throw error;
    });
    if (
      this.current !== current ||
      data.length < 24 ||
      data.readUInt32BE(16) !== crop[2] ||
      data.readUInt32BE(20) !== crop[3]
    ) {
      this.fullFrame = undefined;
      throw new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, '窗口绑定已变化或截帧尺寸不一致');
    }
    if (opts.foreground && this.permittedUntil(current) <= Date.now()) {
      throw new CapyAgentError(ERROR.DEVICE_FOREGROUND_NOT_ALLOWED, '截帧期间前台写租约已失效');
    }
    const contentHash = createHash('sha256').update(data).digest('hex');
    const frame: Frame = {
      data,
      mime: 'image/png',
      width: crop[2],
      height: crop[3],
      space: 'screenshot',
      mode: MODE,
      capturedAt: new Date(at).toISOString(),
      captureMs: performance.now() - clock,
      contentHash,
    };
    if (
      !opts.foreground &&
      opts.region === undefined &&
      epoch === this.observationEpoch &&
      this.active === undefined &&
      (this.fullFrame === undefined || this.fullFrame.clock < clock)
    )
      this.fullFrame = { at, clock, frame };
    return frame;
  }

  /** Resolve only the full image named by the active runtime's observation. */
  async observedFrame(hash: string, binding: WindowBinding, signal?: AbortSignal): Promise<Frame> {
    this.assertActiveBinding(binding);
    const seen = this.fullFrame;
    const requireCurrent = () => {
      if (
        seen === undefined ||
        seen !== this.fullFrame ||
        seen.frame.contentHash !== hash ||
        Date.now() < seen.at ||
        performance.now() - seen.clock >= FRAME_MAX_AGE_MS
      ) {
        throw new CapyAgentError(
          ERROR.DEVICE_CAPTURE_FAILED,
          '缺少该租约的原始画面或画面已过期，请重新观察',
          { detail: 'stale_frame' },
        );
      }
      return seen.frame;
    };
    requireCurrent();
    await this.queryWindowState(signal);
    this.assertActiveBinding(binding);
    return requireCurrent();
  }

  async screenshotStable(opts: StableScreenshotOptions = {}): Promise<StableFrame> {
    const start = performance.now();
    const timeout = Math.min(opts.timeoutMs ?? 1000, 10_000);
    const reference = opts.since?.sha256 ?? this.fullFrame?.frame.contentHash;
    let frame = await this.screenshot({ timeoutMs: timeout, signal: opts.signal });
    let polls = 1;
    let observedChange = reference !== undefined && frame.contentHash !== reference;
    let stable = false;
    while (performance.now() - start < timeout) {
      const interval = Math.max(20, opts.pollIntervalMs ?? 40);
      if (performance.now() - start + interval >= timeout) break;
      await this.wait(interval, opts.signal);
      const last = frame.contentHash;
      frame = await this.screenshot({
        timeoutMs: Math.max(1, Math.ceil(timeout - (performance.now() - start))),
        signal: opts.signal,
      });
      polls++;
      observedChange ||= reference !== undefined && frame.contentHash !== reference;
      stable = (reference === undefined || observedChange) && frame.contentHash === last;
      if (stable) break;
    }
    return { ...frame, stable, observedChange, polls, elapsedMs: performance.now() - start };
  }

  async fingerprint(frame: Frame, signal?: AbortSignal): Promise<LinuxEnvFingerprint> {
    const current = this.bound();
    const transport = await this.probeTransport(signal);
    if (current !== this.current)
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, '探测期间窗口绑定已变化');
    const screen = current.window.screen;
    return {
      schemaVersion: 1,
      platform: 'linux',
      backend: 'x11',
      displayId: this.desktopId,
      binding: BINDING,
      monitorTopologySignature: `${screen.width}x${screen.height}@${current.binding.dpi}:${current.window.nativeIdentity[12]}`,
      captureMode: MODE,
      inputMode: transport.xtest ? 'foreground' : 'unverified',
      inputVerification: transport.xtest ? 'transport_only' : 'not_exercised',
      gameProfileRef: current.profile,
      ...(current.binding.exeIdentity === undefined
        ? {}
        : { exeIdentity: current.binding.exeIdentity }),
      windowClass: current.binding.className,
      windowMode: current.binding.windowMode,
      clientArea: current.binding.clientArea,
      dpi: current.binding.dpi,
      screenshotSpace: { width: frame.width, height: frame.height },
      recordedAt: frame.capturedAt,
    };
  }

  async probeInput(_plan: ProbePlan, signal?: AbortSignal): Promise<InputProbeResult> {
    const frame = await this.screenshot({ signal });
    const fingerprint = await this.fingerprint(frame, signal);
    return {
      status: 'unverified',
      inputMode: fingerprint.inputMode,
      keyMode: fingerprint.inputMode,
      captureMode: MODE,
      cacheHit: false,
      cacheKeyHash: createHash('sha256').update(fingerprint.monitorTopologySignature).digest('hex'),
      anchoredTouch: 'unavailable',
      attempts: [],
      decidedAt: new Date().toISOString(),
    };
  }

  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    await delay(ms, undefined, { signal: this.signal(signal) });
  }

  async queryWindowState(signal?: AbortSignal): Promise<WindowState> {
    const current = this.bound();
    const [focused = '0x0', rx, ry, order = '', topmost, alpha] = (
      await this.run(['state', ...current.window.nativeIdentity], signal)
    )
      .toString()
      .trim()
      .split('\t');
    this.assertActiveBinding(current.binding);
    return {
      windowExists: true,
      minimized: false,
      foregroundHwndHex: focused,
      topmost: topmost === '1',
      zOrderKey: order,
      layered: Number(alpha) >= 0,
      opacity: Number(alpha) < 0 ? null : Number(alpha),
      cursor: { x: Number(rx), y: Number(ry) },
      clientArea: current.binding.clientArea,
      dpi: current.binding.dpi,
      sampledAt: new Date().toISOString(),
    };
  }

  private point(point: RelPoint): [number, number] {
    const { width, height } = this.bound().binding.clientArea;
    if (![point.x, point.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1))
      throw new CapyAgentError(ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS, '输入坐标超出窗口客户区');
    return [
      Math.min(width - 1, Math.floor(point.x * width)),
      Math.min(height - 1, Math.floor(point.y * height)),
    ];
  }

  private async cursor(): Promise<RelPoint> {
    const { window } = this.bound();
    const { cursor } = await this.queryWindowState();
    return {
      x: (cursor.x - window.x + 0.5) / window.summary.clientArea.width,
      y: (cursor.y - window.y + 0.5) / window.summary.clientArea.height,
    };
  }

  private permittedUntil(current: Current): number {
    try {
      return this.current === current ? (this.permit?.(current.binding) ?? 0) : 0;
    } catch {
      return 0;
    }
  }

  private async dispatch(
    kind: string,
    a: readonly (number | string)[],
    opts: InputOptions,
    duration = 0,
  ): Promise<InputDispatchResult> {
    const started = performance.now();
    const receipt = (
      outcome: InputDispatchResult['outcome'],
      errorCode?: ErrorCode,
    ): InputDispatchResult => ({
      mode: opts.mode,
      outcome,
      dispatched: outcome !== 'not_sent',
      at: new Date().toISOString(),
      dispatchMs: performance.now() - started,
      ...(errorCode === undefined ? {} : { errorCode }),
    });
    if (this.lifetime.signal.aborted || opts.signal?.aborted)
      return receipt('not_sent', ERROR.DEVICE_CANCELLED);
    const current = this.bound();
    const seen = this.fullFrame;
    const permitted = () => this.permittedUntil(current);
    if (
      opts.mode !== 'foreground' ||
      this.writeDisabled ||
      this.active !== undefined ||
      permitted() <= Date.now()
    )
      return receipt('not_sent', ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);
    if (!seen || Date.now() < seen.at || performance.now() - seen.clock >= FRAME_MAX_AGE_MS)
      return receipt('not_sent', ERROR.DEVICE_GEOMETRY_UNSUPPORTED);
    const now = Date.now();
    const deadline = Math.floor(permitted());
    const freshUntil = Math.min(deadline, seen.at + FRAME_MAX_AGE_MS);
    const timeout = Math.min(opts.timeoutMs ?? duration + 750, 6000);
    if (freshUntil <= now || deadline - now <= duration + 60 || timeout <= duration + 60)
      return receipt('not_sent', ERROR.DEVICE_CANCELLED);
    this.fullFrame = undefined;
    this.observationEpoch++;
    const worker = startNative(
      this.helper,
      [
        'input',
        ...current.window.nativeIdentity,
        String(freshUntil),
        String(deadline),
        kind,
        ...a.map(String),
      ],
      { env: this.env, timeoutMs: timeout, signal: this.signal(opts.signal), limit: 128 },
    );
    const finished = Promise.withResolvers<void>();
    this.active = { abort: worker.abort, finished: finished.promise };
    const watcher = setInterval(() => {
      if (permitted() <= Date.now()) worker.abort();
    }, 20);
    watcher.unref();
    try {
      const result = await worker.done;
      const status = result.stdout.toString().trim();
      if (result.code === 0 && status === 'sent') return receipt('sent');
      const error = nativeError(result);
      if (status === 'not_sent' || result.spawnError) return receipt('not_sent', error.code);
      if (status === 'unknown') return receipt('unknown', error.code);
      // No terminal receipt means cleanup and the delivery outcome are unknown.
      this.writeDisabled = true;
      return receipt('unknown', ERROR.DEVICE_INPUT_UNAVAILABLE);
    } finally {
      clearInterval(watcher);
      this.active = undefined;
      finished.resolve();
    }
  }

  async click(point: RelPoint, opts: InputOptions): Promise<InputDispatchResult> {
    const count = opts.count ?? 1;
    return this.dispatch(
      'tap',
      [...this.point(point), BUTTON[opts.button ?? 'left'], count],
      opts,
      (count - 1) * 85,
    );
  }

  async drag(from: RelPoint, to: RelPoint, opts: DragOptions): Promise<InputDispatchResult> {
    const ms = opts.durationMs ?? 250;
    return this.dispatch(
      'drag',
      [
        ...this.point(from),
        ...this.point(to),
        BUTTON[opts.button ?? 'left'],
        ms,
        opts.steps ?? Math.max(1, Math.min(64, Math.ceil(ms / 20))),
      ],
      opts,
      ms,
    );
  }

  async key(keys: string[], opts: InputOptions): Promise<InputDispatchResult> {
    return this.sendKeys('key', keys, 0, opts);
  }
  async chord(keys: string[], opts: InputOptions): Promise<InputDispatchResult> {
    return this.sendKeys('chord', keys, 0, opts);
  }
  async hold(key: string, ms: number, opts: InputOptions): Promise<InputDispatchResult> {
    return this.sendKeys('key', [key], ms, opts);
  }

  private sendKeys(
    kind: 'key' | 'chord',
    keys: string[],
    ms: number,
    opts: InputOptions,
  ): Promise<InputDispatchResult> {
    return this.dispatch(
      kind,
      [
        ms,
        keys.length,
        ...keys.map((key) => (Object.hasOwn(KEYS, key) ? (KEYS[key] as string) : key)),
      ],
      opts,
      ms,
    );
  }

  async moveTo(to: RelPoint, ms: number, opts: InputOptions): Promise<InputDispatchResult> {
    return this.dispatch(
      'move',
      [
        ...this.point(await this.cursor()),
        ...this.point(to),
        0,
        ms,
        Math.max(1, Math.min(64, Math.ceil(ms / 20))),
      ],
      opts,
      ms,
    );
  }

  async holdButton(
    button: MouseButton,
    ms: number,
    opts: InputOptions,
  ): Promise<InputDispatchResult> {
    return this.dispatch(
      'hold',
      [...this.point(await this.cursor()), BUTTON[button], ms],
      opts,
      ms,
    );
  }

  async wheelAt(
    point: RelPoint,
    axis: InputAxis,
    steps: number,
    opts: InputOptions,
  ): Promise<InputDispatchResult> {
    const button = axis === 'horizontal' ? (steps < 0 ? 6 : 7) : steps < 0 ? 4 : 5;
    return this.dispatch(
      'wheel',
      [...this.point(point), button, Math.abs(steps)],
      opts,
      Math.max(0, Math.abs(steps) - 1) * 10,
    );
  }

  startRecording(options: {
    deadline: number;
    signal: AbortSignal;
    onLine: (line: string) => void;
  }) {
    const current = this.bound();
    if (
      this.active !== undefined ||
      this.permittedUntil(current) < options.deadline ||
      options.deadline <= Date.now()
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
        '没有覆盖整个录制时段的前台写租约',
      );
    }
    this.fullFrame = undefined;
    this.observationEpoch++;
    let tail = '';
    let complete = false;
    const recording = startNative(
      this.helper,
      ['record', ...current.window.nativeIdentity, String(options.deadline)],
      {
        env: this.env,
        signal: this.signal(options.signal),
        timeoutMs: options.deadline - Date.now() + 500,
        limit: 800_000,
        stream: (chunk) => {
          const lines = (tail + chunk.toString('ascii')).split('\n');
          tail = lines.pop() ?? '';
          for (const line of lines) {
            if (line === 'complete') complete = true;
            else options.onLine(line);
          }
        },
      },
    );
    const watcher = setInterval(() => {
      if (this.permittedUntil(current) <= Date.now()) recording.abort();
    }, 25);
    watcher.unref();
    const finished = recording.done.then(() => {
      clearInterval(watcher);
      this.active = undefined;
    });
    this.active = { abort: recording.abort, finished };
    return {
      stop: recording.stop,
      done: recording.done.then((result) => {
        if (result.code !== 0 || result.aborted || !complete) throw nativeError(result);
      }),
    };
  }

  async drain(): Promise<void> {
    const active = this.active;
    if (active !== undefined) {
      active.abort();
      await active.finished;
    }
    if (this.writeDisabled)
      throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, '无法确认释放已按下的输入');
  }

  cancel(_reason: CancelReason): void {
    this.lifetime.abort();
  }
  async close(): Promise<void> {
    this.cancel('shutdown');
    await this.drain();
    this.unbind();
  }
  async dispose(): Promise<void> {
    await this.close();
  }
}

function clipRegion(
  region: Region | undefined,
  width: number,
  height: number,
): [number, number, number, number] {
  if (region === undefined) return [0, 0, width, height];
  const x = Math.floor(region.x * width),
    y = Math.floor(region.y * height);
  const right = Math.ceil((region.x + region.width) * width),
    bottom = Math.ceil((region.y + region.height) * height);
  if (
    x < 0 ||
    y < 0 ||
    x >= right ||
    y >= bottom ||
    right > width ||
    bottom > height ||
    ![x, y, right, bottom].every(Number.isSafeInteger)
  )
    throw new CapyAgentError(ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS, '截图区域超出目标窗口');
  return [x, y, right - x, bottom - y];
}
