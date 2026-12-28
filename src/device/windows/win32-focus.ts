import { type ChildProcessByStdio, spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

/**
 * 前台焦点恢复（Issue #100、TRD §6.4）。
 *
 * 只服务 `foreground` 输入方式：当绑定的游戏窗口失去系统前台焦点时，
 * 直接 `SetForegroundWindow` 会被 Windows 前台锁拒绝，因此使用
 * `AttachThreadInput(当前线程, 当前前台线程, true)` → `SetForegroundWindow(target)`
 * → detach → 250 ms 后校验 `GetForegroundWindow()`。不伪造按键（Alt 欺骗只作兜底研究）。
 *
 * 契约：
 * - 结果只有 recovered / not recovered 两种，失败原因明确分类，不抛未知错误；
 * - 每次调用最多执行一次 attach/setfg/detach/verify 序列，不做循环重试；
 * - 本文件不 import 任何游戏/工作流模块，也不被 `DevicePort` 暴露的契约引用。
 */

export type FocusRecoveryFailureReason =
  | 'unsupported_platform'
  | 'invalid_target'
  | 'window_lost'
  | 'verification_failed'
  | 'timeout'
  | 'host_unavailable';

export type FocusRecoveryResult =
  | {
      recovered: true;
      foregroundHwndHex: string;
      /** 调用前目标已在前台，未执行 attach。 */
      alreadyFocused: boolean;
      elapsedMs: number;
    }
  | {
      recovered: false;
      reason: FocusRecoveryFailureReason;
      foregroundHwndHex: string | null;
      elapsedMs: number;
      detail?: string;
    };

export interface FocusRecoveryBackend {
  /** 尝试把 `hwndHex` 提到系统前台；不抛异常，失败以 reason 返回。 */
  recover(hwndHex: string): Promise<FocusRecoveryResult>;
  close(): Promise<void>;
}

export type FocusPowerShellOutput = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
};

/** 测试接缝：替身 PowerShell 执行器；不传则真的启动 `powershell.exe`。 */
export type FocusPowerShellRunner = (script: string) => Promise<FocusPowerShellOutput>;

export type Win32FocusOptions = {
  /** 单次恢复（含宿主启动与 250 ms 校验等待）的总预算；默认 5 s。 */
  timeoutMs?: number;
  powershellPath?: string;
  runPowerShell?: FocusPowerShellRunner;
  /** 校验前的稳定等待，默认 250 ms；测试可缩短。 */
  settleMs?: number;
  /** 测试接缝：覆盖平台判定。 */
  platform?: NodeJS.Platform;
  clock?: () => number;
};

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_SETTLE_MS = 250;
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const HWND_PATTERN = /^0x[0-9a-fA-F]{1,16}$/;

/**
 * 内联 C# 宿主：一次 `Add-Type`，执行 attach → setfg → detach → sleep → verify，
 * 并输出一行 JSON。输出只含 ASCII，不依赖控制台代码页。
 */
const FOCUS_HOST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class CapyAgentFocusRecovery
{
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

    private static string Hex(IntPtr h)
    {
        return "0x" + ((ulong)h.ToInt64()).ToString("X8");
    }

    public static string Run(long targetValue, int settleMs)
    {
        IntPtr target = new IntPtr(targetValue);
        if (!IsWindow(target))
        {
            return "{\"focused\":false,\"windowLost\":true,\"foreground\":null}";
        }
        IntPtr before = GetForegroundWindow();
        if (before == target)
        {
            return "{\"focused\":true,\"alreadyFocused\":true,\"foreground\":\"" + Hex(before) + "\"}";
        }
        uint current = GetCurrentThreadId();
        uint foregroundThread = GetWindowThreadProcessId(before, IntPtr.Zero);
        bool attached = false;
        bool setReturned = false;
        bool broughtToTop = false;
        try
        {
            if (foregroundThread != 0 && foregroundThread != current)
            {
                attached = AttachThreadInput(current, foregroundThread, true);
            }
            setReturned = SetForegroundWindow(target);
            // 本机的隐藏 PowerShell 宿主上 SetForegroundWindow 仍返回 false 且不改变前台；
            // 共享输入队列后 BringWindowToTop 能在同一次恢复内完成激活。仍是单次尝试。
            broughtToTop = BringWindowToTop(target);
        }
        finally
        {
            if (attached)
            {
                AttachThreadInput(current, foregroundThread, false);
            }
        }
        Thread.Sleep(settleMs);
        IntPtr after = GetForegroundWindow();
        bool focused = after == target;
        return "{\"focused\":" + (focused ? "true" : "false")
            + ",\"foreground\":\"" + Hex(after) + "\""
            + ",\"attached\":" + (attached ? "true" : "false")
            + ",\"setForegroundWindow\":" + (setReturned ? "true" : "false")
            + ",\"broughtToTop\":" + (broughtToTop ? "true" : "false") + "}";
    }
}
'@
Add-Type -TypeDefinition $source
[Console]::Out.WriteLine([CapyAgentFocusRecovery]::Run([long]__TARGET__, __SETTLE_MS__))
`;

export class Win32Focus implements FocusRecoveryBackend {
  private readonly timeoutMs: number;
  private readonly settleMs: number;
  private readonly powershellPath: string;
  private readonly runPowerShell: FocusPowerShellRunner;
  private readonly platform: NodeJS.Platform;
  private readonly clock: () => number;
  private closed = false;

  constructor(options: Win32FocusOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    this.powershellPath = options.powershellPath ?? 'powershell.exe';
    this.platform = options.platform ?? process.platform;
    this.clock = options.clock ?? Date.now;
    this.runPowerShell =
      options.runPowerShell ??
      ((script) => defaultPowerShell(script, this.timeoutMs, this.powershellPath));
  }

  async recover(hwndHex: string): Promise<FocusRecoveryResult> {
    const started = this.clock();
    const elapsed = (): number => Math.max(0, this.clock() - started);
    if (this.closed) {
      return {
        recovered: false,
        reason: 'host_unavailable',
        foregroundHwndHex: null,
        elapsedMs: elapsed(),
        detail: 'backend closed',
      };
    }
    if (this.platform !== 'win32') {
      return {
        recovered: false,
        reason: 'unsupported_platform',
        foregroundHwndHex: null,
        elapsedMs: elapsed(),
      };
    }
    if (!HWND_PATTERN.test(hwndHex)) {
      return {
        recovered: false,
        reason: 'invalid_target',
        foregroundHwndHex: null,
        elapsedMs: elapsed(),
      };
    }

    let output: FocusPowerShellOutput;
    try {
      output = await this.runPowerShell(buildFocusScript(hwndHex, this.settleMs));
    } catch (error) {
      return {
        recovered: false,
        reason: 'host_unavailable',
        foregroundHwndHex: null,
        elapsedMs: elapsed(),
        detail: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
      };
    }

    if (output.timedOut) {
      return {
        recovered: false,
        reason: 'timeout',
        foregroundHwndHex: null,
        elapsedMs: elapsed(),
      };
    }
    if (output.spawnError !== undefined) {
      return {
        recovered: false,
        reason: 'host_unavailable',
        foregroundHwndHex: null,
        elapsedMs: elapsed(),
        detail: output.spawnError.slice(0, 300),
      };
    }

    const parsed = parseFocusOutput(output.stdout);
    if (parsed === null) {
      const detail = output.stderr.trim().slice(0, 300);
      return {
        recovered: false,
        reason: 'host_unavailable',
        foregroundHwndHex: null,
        elapsedMs: elapsed(),
        ...(detail === '' ? {} : { detail: `exit ${String(output.exitCode)}: ${detail}` }),
      };
    }

    if (!parsed.focused) {
      return {
        recovered: false,
        reason: parsed.windowLost ? 'window_lost' : 'verification_failed',
        foregroundHwndHex: parsed.foreground,
        elapsedMs: elapsed(),
      };
    }
    return {
      recovered: true,
      foregroundHwndHex: parsed.foreground ?? hwndHex,
      alreadyFocused: parsed.alreadyFocused,
      elapsedMs: elapsed(),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/**
 * Read-only foreground query (T11): observes `GetForegroundWindow()` only.
 * It never calls AttachThreadInput/SetForegroundWindow/BringWindowToTop, so
 * the desktop coordinator can verify the user has not switched away before
 * granting or dispatching without ever stealing focus back.
 */
export type ForegroundQueryResult =
  | { readonly ok: true; readonly hwndHex: string | null; readonly elapsedMs: number }
  | {
      readonly ok: false;
      readonly reason: FocusRecoveryFailureReason;
      readonly elapsedMs: number;
      readonly detail?: string;
    };

const FOREGROUND_QUERY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;

public static class CapyAgentForegroundQuery
{
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();

    public static string Run()
    {
        IntPtr h = GetForegroundWindow();
        return "{\"foreground\":\"0x" + ((ulong)h.ToInt64()).ToString("X8") + "\"}";
    }
}
'@
Add-Type -TypeDefinition $source
[Console]::Out.WriteLine([CapyAgentForegroundQuery]::Run())
`;

export class Win32ForegroundObserver {
  private readonly timeoutMs: number;
  private readonly powershellPath: string;
  private readonly runPowerShell: FocusPowerShellRunner;
  private readonly platform: NodeJS.Platform;
  private readonly clock: () => number;
  private closed = false;

  constructor(options: Win32FocusOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.powershellPath = options.powershellPath ?? 'powershell.exe';
    this.platform = options.platform ?? process.platform;
    this.clock = options.clock ?? Date.now;
    this.runPowerShell =
      options.runPowerShell ??
      ((script) => defaultPowerShell(script, this.timeoutMs, this.powershellPath));
  }

  /** `null` means unknown/unsupported/failed; callers must fail closed. */
  async currentForeground(): Promise<string | null> {
    const result = await this.query();
    return result.ok ? result.hwndHex : null;
  }

  async query(): Promise<ForegroundQueryResult> {
    const started = this.clock();
    const elapsed = (): number => Math.max(0, this.clock() - started);
    if (this.closed) {
      return {
        ok: false,
        reason: 'host_unavailable',
        elapsedMs: elapsed(),
        detail: 'observer closed',
      };
    }
    if (this.platform !== 'win32') {
      return { ok: false, reason: 'unsupported_platform', elapsedMs: elapsed() };
    }
    let output: FocusPowerShellOutput;
    try {
      output = await this.runPowerShell(FOREGROUND_QUERY_SCRIPT);
    } catch (error) {
      return {
        ok: false,
        reason: 'host_unavailable',
        elapsedMs: elapsed(),
        detail: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
      };
    }
    if (output.timedOut) {
      return { ok: false, reason: 'timeout', elapsedMs: elapsed() };
    }
    if (output.spawnError !== undefined) {
      return {
        ok: false,
        reason: 'host_unavailable',
        elapsedMs: elapsed(),
        detail: output.spawnError.slice(0, 300),
      };
    }
    const parsed = parseForegroundOutput(output.stdout);
    if (parsed === undefined) {
      const detail = output.stderr.trim().slice(0, 300);
      return {
        ok: false,
        reason: 'host_unavailable',
        elapsedMs: elapsed(),
        ...(detail === '' ? {} : { detail: `exit ${String(output.exitCode)}: ${detail}` }),
      };
    }
    return { ok: true, hwndHex: parsed, elapsedMs: elapsed() };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function parseForegroundOutput(stdout: string): string | null | undefined {
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? '';
    if (line === '' || !line.startsWith('{')) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (raw === null || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.foreground !== 'string') continue;
    if (!HWND_PATTERN.test(record.foreground)) return undefined;
    const normalized = BigInt(record.foreground) === 0n ? null : record.foreground;
    return normalized;
  }
  return undefined;
}

function buildFocusScript(hwndHex: string, settleMs: number): string {
  const targetValue = BigInt(hwndHex).toString(10);
  return FOCUS_HOST_SCRIPT.replace('__TARGET__', targetValue).replace(
    '__SETTLE_MS__',
    String(Math.max(0, Math.trunc(settleMs))),
  );
}

type ParsedFocusOutput = {
  focused: boolean;
  foreground: string | null;
  windowLost: boolean;
  alreadyFocused: boolean;
};

/** 从宿主输出中取最后一行含 `focused` 的 JSON；形状不符返回 null。 */
function parseFocusOutput(stdout: string): ParsedFocusOutput | null {
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? '';
    if (line === '' || !line.startsWith('{')) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (raw === null || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.focused !== 'boolean') continue;
    const foreground =
      typeof record.foreground === 'string' && HWND_PATTERN.test(record.foreground)
        ? record.foreground
        : null;
    return {
      focused: record.focused,
      foreground,
      windowLost: record.windowLost === true,
      alreadyFocused: record.alreadyFocused === true,
    };
  }
  return null;
}

async function defaultPowerShell(
  script: string,
  timeoutMs: number,
  powershellPath: string,
): Promise<FocusPowerShellOutput> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const { promise, resolve } = Promise.withResolvers<FocusPowerShellOutput>();
  let child: ChildProcessByStdio<null, Readable, Readable>;
  try {
    child = spawn(
      powershellPath,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    resolve({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      spawnError: error instanceof Error ? error.message : String(error),
    });
    return promise;
  }

  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let settled = false;
  const finish = (result: FocusPowerShellOutput): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(result);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill();
    } catch {
      // 进程可能已退出。
    }
  }, timeoutMs);

  child.stdout.on('data', (chunk: Buffer) => {
    if (stdout.length < OUTPUT_LIMIT_BYTES) stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < OUTPUT_LIMIT_BYTES) stderr += chunk.toString('utf8');
  });
  child.on('error', (error: Error) => {
    finish({
      exitCode: null,
      stdout,
      stderr,
      timedOut,
      spawnError: error.message,
    });
  });
  child.on('close', (code: number | null) => {
    finish({ exitCode: code, stdout, stderr, timedOut });
  });
  return promise;
}
