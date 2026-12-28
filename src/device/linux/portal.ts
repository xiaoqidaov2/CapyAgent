import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(new URL('./capyagent-portal', import.meta.url));
const PNG_LIMIT = 16 * 1024 * 1024;
const DISPATCH = Buffer.from('dispatch\n');

export type LinuxDisplay = 'wayland' | 'x11' | 'none';
export type LinuxPortalOptions = {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Absolute path to a trusted, explicitly selected helper. */
  helperPath?: string;
};

type PortalErrorCode =
  | 'not_wayland'
  | 'helper_missing'
  | 'no_bus'
  | 'no_portal'
  | 'denied'
  | 'timeout'
  | 'cancelled'
  | 'revoked'
  | 'invalid_response'
  | 'unavailable'
  | 'invalid_image'
  | 'mapping_unavailable'
  | 'media_unavailable'
  | 'dispatch_unknown'
  | 'consent_required';

const REASONS: Record<PortalErrorCode, string> = {
  not_wayland: '当前不是 Linux Wayland 会话，不使用 XWayland 代替。',
  helper_missing:
    'Wayland 辅助程序缺失或不能执行；需要带 capyagent-portal 和系统 GLib/GIO 的 Linux 包。',
  no_bus: '没有可用的用户 D-Bus 会话；请在已登录的 Wayland 桌面中运行。',
  no_portal: '无法连接桌面 Portal；需要 xdg-desktop-portal 及当前合成器的后端。',
  denied: '用户或桌面 Portal 未授予本次权限。',
  timeout: '桌面 Portal 请求超时，已取消等待。',
  cancelled: '本次桌面 Portal 请求已取消。',
  revoked: '桌面 Portal 会话已断开或被撤销。',
  invalid_response: '桌面 Portal 返回了无法验证的请求或会话结果。',
  unavailable: '桌面 Portal 未完成该请求；请检查当前合成器的对应后端及桌面权限。',
  invalid_image: '桌面 Portal 没有返回可读的本地 PNG，或图片超过安全大小上限。',
  mapping_unavailable:
    '无法确定同一显示器流的坐标映射（需要 ScreenCast v6、稳定流标识和等尺寸像素；坐标不得越界），未发送输入。',
  media_unavailable:
    '无法读取授权的 PipeWire 流；需要 PipeWire、GStreamer 工具以及 pipewiresrc、videoconvert、pngenc、fdsink 插件。',
  dispatch_unknown: '移动请求已尝试发送，但结果未知；请先核对指针位置，不要自动重试。',
  consent_required: 'Wayland 截图和输入需要显式交互请求，以及本次桌面 Portal 授权。',
};

// Codes 10–21 are an ordered protocol with portal-helper.c.
const HELPER_ERRORS: readonly PortalErrorCode[] = [
  'no_bus',
  'no_portal',
  'denied',
  'timeout',
  'cancelled',
  'revoked',
  'invalid_response',
  'unavailable',
  'invalid_image',
  'mapping_unavailable',
  'media_unavailable',
  'dispatch_unknown',
];

export class LinuxPortalError extends Error {
  constructor(readonly code: PortalErrorCode) {
    super(REASONS[code]);
    this.name = 'LinuxPortalError';
  }
}

export type LinuxPortalCapabilities = {
  display: LinuxDisplay;
  status: 'ok' | PortalErrorCode;
  screenshot: { available: boolean; reason: string };
  screenCast: { available: boolean; reason: string };
  input: { available: boolean; reason: string };
};

export type LinuxPortalScreenshot = {
  bytes: Buffer;
  mimeType: 'image/png';
  width: number;
  height: number;
};

export function detectLinuxDisplay(env: NodeJS.ProcessEnv = process.env): LinuxDisplay {
  if (process.platform !== 'linux') return 'none';
  const session = env.XDG_SESSION_TYPE?.toLowerCase();
  if (session === 'wayland' || env.WAYLAND_DISPLAY || env.WAYLAND_SOCKET) return 'wayland';
  if (session === 'tty' || session === 'unspecified') return 'none';
  return env.DISPLAY ? 'x11' : 'none';
}

function helperEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Keep the local user bus, locale and system tool search; do not inherit credentials,
  // dynamic injection variables, implicit X11 bus autolaunch, or workspace programs.
  const result: NodeJS.ProcessEnv = {};
  for (const key of [
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_DATA_DIRS',
    'XDG_CACHE_HOME',
    'HOME',
    'LANG',
    'LANGUAGE',
    'LC_ALL',
  ]) {
    if (env[key] !== undefined) result[key] = env[key];
  }
  result.PATH =
    (env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').filter(isAbsolute).join(':') ||
    '/usr/bin:/bin';
  return result;
}

function runHelper(
  mode: 'probe' | 'screenshot' | 'move',
  options: LinuxPortalOptions,
  args: readonly string[] = [],
): Promise<Buffer> {
  const {
    env = process.env,
    signal,
    helperPath = HELPER,
    timeoutMs = mode === 'probe' ? 3000 : 60000,
  } = options;
  if (detectLinuxDisplay(env) !== 'wayland') throw new LinuxPortalError('not_wayland');
  if (!isAbsolute(helperPath)) throw new LinuxPortalError('helper_missing');
  if (signal?.aborted) throw new LinuxPortalError('cancelled');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    throw new RangeError('Wayland Portal 超时必须为 1–120000 毫秒。');
  }
  const cap = mode === 'screenshot' ? PNG_LIMIT : 256;
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const child = spawn(helperPath, [mode, String(timeoutMs), ...args], {
    env: helperEnvironment(env),
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const chunks: Buffer[] = [];
  let received = 0;
  let stopping: PortalErrorCode | undefined;
  let spawnError: PortalErrorCode | undefined;
  let forceTimer: NodeJS.Timeout | undefined;
  const sendSignal = (kind: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, kind);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(kind);
    }
  };
  const stop = (reason: PortalErrorCode) => {
    if (stopping !== undefined) return;
    stopping = reason;
    sendSignal('SIGTERM');
    forceTimer = setTimeout(() => sendSignal('SIGKILL'), 700);
    forceTimer.unref();
  };
  let tooLarge = false;
  child.stdout.on('data', (chunk: Buffer) => {
    if (tooLarge) return;
    received += chunk.length;
    if (received > cap) {
      tooLarge = true;
      stop(mode === 'screenshot' ? 'invalid_image' : 'invalid_response');
    } else {
      chunks.push(chunk);
    }
  });
  child.once('error', (error: NodeJS.ErrnoException) => {
    spawnError =
      error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'ENOEXEC'
        ? 'helper_missing'
        : 'unavailable';
  });
  const onAbort = () => stop('cancelled');
  signal?.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => stop('timeout'), timeoutMs + 650);
  timeout.unref();
  child.once('close', (code) => {
    clearTimeout(timeout);
    clearTimeout(forceTimer);
    signal?.removeEventListener('abort', onAbort);
    const output =
      chunks.length === 1
        ? (chunks[0] as Buffer)
        : Buffer.concat(chunks, received > cap ? undefined : received);
    if (code === 0 && !tooLarge && !spawnError && (mode === 'move' || !stopping)) {
      if (mode === 'move' && !output.equals(DISPATCH))
        reject(new LinuxPortalError('invalid_response'));
      else resolve(output);
      return;
    }
    const error = code === null ? undefined : HELPER_ERRORS[code - 10];
    const reason =
      mode === 'move' && (error === 'dispatch_unknown' || output.equals(DISPATCH))
        ? 'dispatch_unknown'
        : (spawnError ?? stopping ?? error ?? 'unavailable');
    reject(new LinuxPortalError(reason));
  });
  if (signal?.aborted) onAbort();
  return promise;
}

export async function probeLinuxPortal(
  options: LinuxPortalOptions = {},
): Promise<LinuxPortalCapabilities> {
  const display = detectLinuxDisplay(options.env);
  try {
    const output = await runHelper('probe', options);
    const text = output.toString('ascii');
    if (!/^\d+ \d+ \d+ \d+ \d+ [01]\n$/.test(text)) throw new LinuxPortalError('invalid_response');
    const [shot = 0, cast = 0, sources = 0, remote = 0, devices = 0, gst = 0] = text
      .trim()
      .split(' ')
      .map(Number);
    const screenshot = shot >= 2;
    const hasStream = cast > 0 && (sources & 3) !== 0;
    const hasMapping = cast >= 6 && (sources & 1) !== 0;
    const hasPointer = remote > 0 && (devices & 2) !== 0;
    return {
      display,
      status: 'ok',
      screenshot: {
        available: screenshot,
        reason: screenshot
          ? `Screenshot v${shot} 已公告；需显式请求，并在桌面中确认截图范围。`
          : '当前后端未公告交互式 Screenshot v2。',
      },
      screenCast: {
        available: hasStream,
        reason: hasStream
          ? `ScreenCast v${cast} 已公告；实际画面需要用户选源及 PipeWire。`
          : '当前后端未公告显示器或窗口共享源。',
      },
      input: {
        available: hasMapping && hasPointer && gst === 1,
        reason: !hasMapping
          ? REASONS.mapping_unavailable
          : !hasPointer
            ? 'RemoteDesktop 后端未公告指针设备；截图授权不能用于输入。'
            : gst !== 1
              ? REASONS.media_unavailable
              : '可请求一次指针移动；仍须桌面授权和本次画面的坐标核验，不支持点击、键盘或窗口租约。',
      },
    };
  } catch (error) {
    if (!(error instanceof LinuxPortalError)) throw error;
    const capability = { available: false, reason: error.message };
    return {
      display,
      status: error.code,
      screenshot: capability,
      screenCast: capability,
      input: capability,
    };
  }
}

/** A one-shot interactive Screenshot, not a ScreenCast grant or a window-bound frame. */
export async function captureLinuxPortalScreenshot(
  options: LinuxPortalOptions & { interactive: true },
): Promise<LinuxPortalScreenshot> {
  if (options.interactive !== true) throw new LinuxPortalError('consent_required');
  const bytes = await runHelper('screenshot', options);
  if (
    bytes.length < 45 ||
    bytes.readUInt32BE(0) !== 0x89504e47 ||
    bytes.readUInt32BE(12) !== 0x49484452
  ) {
    throw new LinuxPortalError('invalid_image');
  }
  return {
    bytes,
    mimeType: 'image/png',
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

/** Sends at most one absolute motion within a fresh, user-selected monitor stream. */
export async function moveLinuxPortalPointer(
  options: LinuxPortalOptions & { interactive: true; x: number; y: number },
): Promise<void> {
  if (options.interactive !== true) throw new LinuxPortalError('consent_required');
  const { x, y } = options;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= 8192 || y >= 8192) {
    throw new LinuxPortalError('mapping_unavailable');
  }
  await runHelper('move', options, [String(x), String(y)]);
}
