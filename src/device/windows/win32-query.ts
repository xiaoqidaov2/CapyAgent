import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { TextDecoder } from 'node:util';
import { deflateRawSync } from 'node:zlib';
import type { IntegrityLevel, WindowState } from '../../contracts/device.js';
import { integrityLevelSchema } from '../../contracts/device.js';

/**
 * 只读窗口状态查询（TRD §6.6 "已知缺口：窗口状态查询"、§6.11 待决 3）。
 *
 * 绑定层不暴露 Z-order、置顶、图层样式、不透明度、前台窗口与光标位置，本节用
 * **只读 Win32 API** 补齐：`IsWindow`、`GetClientRect`、`GetWindowLongW`、
 * `GetLayeredWindowAttributes`、`GetForegroundWindow`、`GetCursorPos`、
 * `GetWindowThreadProcessId`、`GetWindow`、`MonitorFromWindow`、
 * `GetMonitorInfoW`、`OpenProcess`/`QueryFullProcessImageNameW`、
 * `GetProcessTimes`、`OpenProcessToken`/`GetTokenInformation`。
 *
 * 硬边界（PRD §14 只读例外）：
 * - 不注入、不发送消息、不截图、不改变窗口状态；只调用只读 API。
 * - 窗口不存在返回 `{ exists: false }`，其余可降级情形返回 `null`；只有宿主在
 *   就绪预算内起不来（含一次重启）才抛 `WindowQueryHostError`，不再静默 `null`。
 * - 实现形态是常驻 PowerShell 宿主 + 内联 C# P/Invoke，一次 `Add-Type`，
 *   之后每请求 0.6–1 ms（实测），满足 §6.1 `queryWindowState` 的 500 ms 预算。
 *
 * 该文件不依赖 `@maaxyz/maa-node`，也不被 `DevicePort` 暴露的契约引用；
 * `windows-device.ts` 只通过 `WindowQueryBackend` 使用它，测试注入假实现。
 */

/* ------------------------------------------------------------------- facts */

export type WindowFacts = {
  exists: boolean;
  pid: number;
  title: string;
  className: string;
  clientArea: { width: number; height: number };
  dpi: number;
  minimized: boolean;
  visible: boolean;
  toolWindow: boolean;
  topmost: boolean;
  layered: boolean;
  /** 0–1；非分层窗口为 null。 */
  opacity: number | null;
  hasCaption: boolean;
  foregroundHwndHex: string;
  /** 目标在 Z 序中的前一个窗口（更靠前的相邻窗口）；顶层为 null。 */
  prevHwndHex: string | null;
  nextHwndHex: string | null;
  cursor: { x: number; y: number };
  processName: string | null;
  processStartedAt: string | null;
  exePath: string | null;
  exeVersion: string | null;
  integrity: IntegrityLevel | null;
  monitor: {
    bounds: { x: number; y: number; width: number; height: number };
    primary: boolean;
  } | null;
  /** Interactive desktop id (`session-<id>:<desktopName>`) when read-only query observed it. */
  desktopId?: string | null;
};

/** Read-only process facts used for launcher/process-tree correlation (T10). */
export type ProcessFacts = {
  pid: number;
  parentPid: number | null;
  processName: string;
  executablePath: string | null;
  startedAt: string | null;
};

export interface WindowQueryBackend {
  /**
   * 查询失败或不可用返回 `null`；窗口不存在返回 `{ exists: false }` 形状。
   * 宿主在就绪预算内起不来（含一次重启）时抛 `WindowQueryHostError`。
   */
  query(hwndHex: string): Promise<WindowFacts | null>;
  /** Structured process list; optional for test backends that only answer window state. */
  queryProcesses?(): Promise<readonly ProcessFacts[] | null>;
  close(): Promise<void>;
}

/** 宿主在就绪预算内起不来（已按配置重启一次）时抛出，调用方据此报设备不可用。 */
export class WindowQueryHostError extends Error {
  constructor(
    message: string,
    /** 实际尝试启动的次数（1 或 2）。 */
    readonly attempts: number,
    /** 每次尝试等待就绪的预算，毫秒。 */
    readonly readyTimeoutMs: number,
  ) {
    super(message);
    this.name = 'WindowQueryHostError';
  }
}

/* --------------------------------------------------------------- pure parts */

const NULL_FACTS: WindowFacts = {
  exists: false,
  pid: 0,
  title: '',
  className: '',
  clientArea: { width: 0, height: 0 },
  dpi: 0,
  minimized: false,
  visible: false,
  toolWindow: false,
  topmost: false,
  layered: false,
  opacity: null,
  hasCaption: false,
  foregroundHwndHex: '0x00000000',
  prevHwndHex: null,
  nextHwndHex: null,
  cursor: { x: 0, y: 0 },
  processName: null,
  processStartedAt: null,
  exePath: null,
  exeVersion: null,
  integrity: null,
  monitor: null,
};

/**
 * Z 序的稳定可比表示（§6.1 `zOrderKey`）：置顶位 + 相邻窗口句柄。
 * 只比较"相对相邻窗口的位置"，不用绝对序号，避免全桌面变化造成假阳性。
 */
export function zOrderKeyOf(facts: WindowFacts): string {
  const band = facts.topmost ? 'top' : 'normal';
  const prev = facts.prevHwndHex ?? 'none';
  const next = facts.nextHwndHex ?? 'none';
  return `${band}:prev=${prev}:next=${next}`;
}

/**
 * 把只读事实映射为契约 `WindowState`（§6.1）。窗口不存在时返回 `null`，
 * 调用方据此报 `DEVICE_WINDOW_LOST`。
 */
export function buildWindowState(facts: WindowFacts, sampledAt: string): WindowState | null {
  if (!facts.exists) return null;
  return {
    windowExists: true,
    minimized: facts.minimized,
    foregroundHwndHex: facts.foregroundHwndHex,
    topmost: facts.topmost,
    zOrderKey: zOrderKeyOf(facts),
    layered: facts.layered,
    opacity: facts.layered ? (facts.opacity ?? 1) : null,
    cursor: { x: facts.cursor.x, y: facts.cursor.y },
    clientArea: { width: facts.clientArea.width, height: facts.clientArea.height },
    dpi: facts.dpi,
    sampledAt,
  };
}

/* ------------------------------------------------------------- powershell host */

/**
 * 常驻 PowerShell 宿主的内联 C#。全部为只读 Win32 调用。
 * 输出一行 JSON（`{"ready":true}` 作为就绪信号），之后按行收发。
 */
/** 宿主脚本原文；导出供真机冒烟脚本检查原始输出字节（测试也可注入假宿主）。 */
export const HOST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Windows PowerShell 5.1 用 -EncodedCommand 启动时，[Console]::Out 默认走 OEM/ANSI
# 代码页（中文系统 936/GBK），Node 侧按 UTF-8 解码会把中文标题解成 U+FFFD。
# 编码由宿主声明，客户端只按 UTF-8 解；输入同此，请求串里出现非 ASCII 也一致。
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
$OutputEncoding = $utf8
$cs = @'
using System;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;

public static class LYQuery
{
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO {
        public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags;
    }

    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder info, int length, out int needed);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int index);
    [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfoW(IntPtr m, ref MONITORINFO mi);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr v);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder sb, ref uint size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
    [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, uint len, out uint ret);

    const int GWL_STYLE = -16;
    const int GWL_EXSTYLE = -20;
    const int WS_CAPTION = 0x00C00000;
    const int WS_EX_TOPMOST = 0x8;
    const int WS_EX_LAYERED = 0x80000;
    const int WS_EX_TOOLWINDOW = 0x80;
    const uint GW_HWNDNEXT = 2;
    const uint GW_HWNDPREV = 3;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const uint TOKEN_QUERY = 0x8;
    const int TokenIntegrityLevel = 25;

    public static int Awareness()
    {
        try { return GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()); } catch { return -1; }
    }

    public static bool EnablePerMonitorV2()
    {
        try { return SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { return false; }
    }

    public static string Q(string s)
    {
        if (s == null) return "null";
        var b = new StringBuilder("\"");
        foreach (char ch in s)
        {
            if (ch == '\"' || ch == '\\') b.Append('\\').Append(ch);
            // 非 ASCII 一律转 \uXXXX：输出保持纯 ASCII，与控制台代码页彻底无关，
            // 客户端 JSON.parse 后仍是真实字符。
            else if (ch < 0x20 || ch > 0x7e) b.Append("\\u").Append(((int)ch).ToString("x4"));
            else b.Append(ch);
        }
        b.Append('\"');
        return b.ToString();
    }

    static string Hex(IntPtr h)
    {
        if (h == IntPtr.Zero) return null;
        return "0x" + h.ToInt64().ToString("X8");
    }

    public static string IntegrityLevel(IntPtr h)
    {
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (pid == 0) return null;
        return IntegrityLevelOfPid(pid);
    }

    public static string IntegrityLevelOfPid(uint pid)
    {
        IntPtr proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (proc == IntPtr.Zero) return null;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(proc, TOKEN_QUERY, out token)) return null;
            try
            {
                uint len;
                GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out len);
                if (len == 0) return null;
                IntPtr buf = Marshal.AllocHGlobal((int)len);
                try
                {
                    if (!GetTokenInformation(token, TokenIntegrityLevel, buf, len, out len)) return null;
                    IntPtr sid = Marshal.ReadIntPtr(buf);
                    byte count = Marshal.ReadByte(sid, 1);
                    int subAuthority = Marshal.ReadInt32(sid, 8 + (count - 1) * 4);
                    switch (subAuthority)
                    {
                        case 0x0000: return "untrusted";
                        case 0x1000: return "low";
                        case 0x2000: return "medium";
                        case 0x3000: return "high";
                        case 0x4000: return "system";
                        default: return null;
                    }
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(proc); }
    }

    public static string Describe(string hwndHex)
    {
        string hex = hwndHex.StartsWith("0x", StringComparison.OrdinalIgnoreCase) ? hwndHex.Substring(2) : hwndHex;
        long raw;
        if (!long.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out raw))
            return "{\"exists\":false}";
        IntPtr h = new IntPtr(raw);
        if (!IsWindow(h)) return "{\"exists\":false}";

        RECT cr; GetClientRect(h, out cr);
        uint pid; GetWindowThreadProcessId(h, out pid);
        var title = new StringBuilder(512); GetWindowTextW(h, title, 512);
        var cls = new StringBuilder(256); GetClassNameW(h, cls, 256);
        int style = GetWindowLongW(h, GWL_STYLE);
        int ex = GetWindowLongW(h, GWL_EXSTYLE);
        POINT pt; GetCursorPos(out pt);
        IntPtr fg = GetForegroundWindow();
        IntPtr prev = GetWindow(h, GW_HWNDPREV);
        IntPtr next = GetWindow(h, GW_HWNDNEXT);

        string opacity = "null";
        if ((ex & WS_EX_LAYERED) != 0)
        {
            uint key; byte alpha; uint flags;
            if (GetLayeredWindowAttributes(h, out key, out alpha, out flags))
            {
                if ((flags & 0x2) != 0)
                    opacity = (alpha / 255.0).ToString("0.####", CultureInfo.InvariantCulture);
                else
                    opacity = "1";
            }
            else opacity = "1";
        }

        string monitor = "null";
        IntPtr mon = MonitorFromWindow(h, 2);
        if (mon != IntPtr.Zero)
        {
            var mi = new MONITORINFO();
            mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            if (GetMonitorInfoW(mon, ref mi))
            {
                monitor = "{\"x\":" + mi.rcMonitor.Left + ",\"y\":" + mi.rcMonitor.Top
                    + ",\"width\":" + (mi.rcMonitor.Right - mi.rcMonitor.Left)
                    + ",\"height\":" + (mi.rcMonitor.Bottom - mi.rcMonitor.Top)
                    + ",\"primary\":" + ((mi.dwFlags & 1) != 0 ? "true" : "false") + "}";
            }
        }

        string desktopId = "session-" + Process.GetCurrentProcess().SessionId;
        try
        {
            IntPtr desk = GetThreadDesktop(GetCurrentThreadId());
            if (desk != IntPtr.Zero)
            {
                var deskName = new StringBuilder(256);
                int needed = 0;
                if (GetUserObjectInformationW(desk, 2, deskName, 512, out needed) && deskName.Length > 0)
                    desktopId = desktopId + ":" + deskName.ToString();
            }
        }
        catch { }

        string procName = "null", started = "null", exePath = "null", exeVersion = "null";
        IntPtr proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (proc != IntPtr.Zero)
        {
            try
            {
                uint size = 1024;
                var path = new StringBuilder(1024);
                if (QueryFullProcessImageNameW(proc, 0, path, ref size))
                {
                    string full = path.ToString();
                    exePath = Q(full);
                    procName = Q(Path.GetFileName(full));
                    try
                    {
                        var vi = FileVersionInfo.GetVersionInfo(full);
                        if (!string.IsNullOrEmpty(vi.FileVersion)) exeVersion = Q(vi.FileVersion);
                    }
                    catch { }
                }
                long created, exited, kernel, user;
                if (GetProcessTimes(proc, out created, out exited, out kernel, out user))
                    started = Q(DateTime.FromFileTimeUtc(created).ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture));
            }
            finally { CloseHandle(proc); }
        }

        string integrity = IntegrityLevelOfPid(pid);
        var sb = new StringBuilder();
        sb.Append("{\"exists\":true")
          .Append(",\"pid\":").Append(pid)
          .Append(",\"title\":").Append(Q(title.ToString()))
          .Append(",\"className\":").Append(Q(cls.ToString()))
          .Append(",\"clientWidth\":").Append(cr.Right)
          .Append(",\"clientHeight\":").Append(cr.Bottom)
          .Append(",\"dpi\":").Append(GetDpiForWindow(h))
          .Append(",\"minimized\":").Append(IsIconic(h) ? "true" : "false")
          .Append(",\"visible\":").Append(IsWindowVisible(h) ? "true" : "false")
          .Append(",\"toolWindow\":").Append((ex & WS_EX_TOOLWINDOW) != 0 ? "true" : "false")
          .Append(",\"topmost\":").Append((ex & WS_EX_TOPMOST) != 0 ? "true" : "false")
          .Append(",\"layered\":").Append((ex & WS_EX_LAYERED) != 0 ? "true" : "false")
          .Append(",\"hasCaption\":").Append((style & WS_CAPTION) == WS_CAPTION ? "true" : "false")
          .Append(",\"opacity\":").Append(opacity)
          .Append(",\"foregroundHwndHex\":").Append(Q(Hex(fg)))
          .Append(",\"desktopId\":").Append(Q(desktopId))
          .Append(",\"prevHwndHex\":").Append(Q(Hex(prev)))
          .Append(",\"nextHwndHex\":").Append(Q(Hex(next)))
          .Append(",\"cursorX\":").Append(pt.X)
          .Append(",\"cursorY\":").Append(pt.Y)
          .Append(",\"processName\":").Append(procName)
          .Append(",\"processStartedAt\":").Append(started)
          .Append(",\"exePath\":").Append(exePath)
          .Append(",\"exeVersion\":").Append(exeVersion)
          .Append(",\"integrity\":").Append(Q(integrity))
          .Append(",\"monitor\":").Append(monitor)
          .Append("}");
        return sb.ToString();
    }
}
'@
Add-Type -TypeDefinition $cs -Language CSharp
[LYQuery]::EnablePerMonitorV2() | Out-Null
$out = [Console]::Out
$out.WriteLine('{"ready":true}')
$out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  try {
    $req = $line | ConvertFrom-Json
    if ($req.op -eq 'query') {
      $out.WriteLine('{"id":' + [LYQuery]::Q($req.id) + ',"result":' + [LYQuery]::Describe($req.hwnd) + '}')
    } elseif ($req.op -eq 'processes') {
      $procs = @()
      try {
        $procs = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CreationDate -ErrorAction Stop | ForEach-Object {
          [pscustomobject]@{
            pid = [int]$_.ProcessId
            parentPid = $(if ($null -ne $_.ParentProcessId) { [int]$_.ParentProcessId } else { $null })
            processName = $(if ($null -ne $_.Name) { [string]$_.Name } else { '' })
            executablePath = $(if ($null -ne $_.ExecutablePath) { [string]$_.ExecutablePath } else { $null })
            startedAt = $(if ($null -ne $_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') } else { $null })
          }
        })
      } catch { $procs = @() }
      if ($procs.Count -eq 0) {
        $out.WriteLine('{"id":' + [LYQuery]::Q($req.id) + ',"result":[]}')
      } else {
        $out.WriteLine('{"id":' + [LYQuery]::Q($req.id) + ',"result":' + (ConvertTo-Json -InputObject @($procs) -Depth 4 -Compress) + '}')
      }
    } elseif ($req.op -eq 'ping') {
      $out.WriteLine('{"id":' + [LYQuery]::Q($req.id) + ',"result":"pong"}')
    } else {
      $out.WriteLine('{"id":' + [LYQuery]::Q($req.id) + ',"error":"unknown_op"}')
    }
  } catch {
    $out.WriteLine('{"id":"","error":' + [LYQuery]::Q($_.Exception.Message) + '}')
  }
  $out.Flush()
}
`;

/** 宿主就绪预算的默认值；CI 冷机首次 spawn 可达 20s+，30 s 为覆盖冷机的安全值。 */
const DEFAULT_READY_TIMEOUT_MS = 30_000;

/**
 * 单次查询预算的默认值，与就绪预算一致。
 *
 * 旧值 1500 ms 只覆盖了热宿主的 0.6–1 ms 应答：CI 冷机上 PowerShell 首次
 * `ConvertFrom-Json`/JIT 远超 1.5 s，会把正常应答当成宿主故障、销毁重启并留下
 * 诊断，让「3 秒才就绪」用例在 CI 上偶发失败。默认值必须覆盖冷机首请求。
 */
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;

/** 单次请求超时（宿主已被销毁）的内部错误，用来和业务失败区分。 */
class HostRequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostRequestTimeoutError';
  }
}

/**
 * 宿主的 `-EncodedCommand` 参数。
 *
 * 脚本 base64(UTF-16LE) 后约 33 KB，超过 Windows 命令行 32767 字符上限，
 * `spawn` 直接 ENAMETOOLONG（Node 22.19 与 25 均复现），宿主根本起不来。
 * 因此命令行只放 deflate+base64 的引导脚本（约 14 KB），真脚本在宿主内解压。
 */
function encodedHostCommand(script: string): string {
  const payload = deflateRawSync(Buffer.from(script, 'utf8')).toString('base64');
  const bootstrap = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression | Out-Null
$b = [Convert]::FromBase64String('${payload}')
$ms = New-Object System.IO.MemoryStream
$ms.Write($b, 0, $b.Length)
$ms.Position = 0
$ds = New-Object System.IO.Compression.DeflateStream($ms, [System.IO.Compression.CompressionMode]::Decompress)
$sr = New-Object System.IO.StreamReader($ds, [System.Text.Encoding]::UTF8, $false)
$text = $sr.ReadToEnd()
$sr.Dispose(); $ds.Dispose(); $ms.Dispose()
& ([scriptblock]::Create($text))`;
  return Buffer.from(bootstrap, 'utf16le').toString('base64');
}

type PendingRequest = {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type HostRequest = Record<string, unknown>;

/** 一行 `JSON.stringify` 结果转回 `WindowFacts`；形状不符返回 `null`。 */
function toFacts(raw: Record<string, unknown>): WindowFacts | null {
  if (raw.exists !== true) return NULL_FACTS;
  const num = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

  const pid = num(raw.pid);
  const dpi = num(raw.dpi);
  const width = num(raw.clientWidth);
  const height = num(raw.clientHeight);
  const cursorX = num(raw.cursorX);
  const cursorY = num(raw.cursorY);
  if (pid === null || dpi === null || width === null || height === null) return null;
  if (cursorX === null || cursorY === null) return null;

  const opacityRaw = raw.opacity;
  const opacity =
    typeof opacityRaw === 'number' && Number.isFinite(opacityRaw)
      ? Math.min(1, Math.max(0, opacityRaw))
      : null;

  const integrityRaw = raw.integrity;
  const integrity =
    typeof integrityRaw === 'string' && integrityLevelSchema.safeParse(integrityRaw).success
      ? (integrityRaw as IntegrityLevel)
      : null;

  const monitorRaw = raw.monitor;
  let monitor: WindowFacts['monitor'] = null;
  if (monitorRaw !== null && typeof monitorRaw === 'object') {
    const m = monitorRaw as Record<string, unknown>;
    const x = num(m.x);
    const y = num(m.y);
    const mw = num(m.width);
    const mh = num(m.height);
    if (x !== null && y !== null && mw !== null && mh !== null && mw > 0 && mh > 0) {
      monitor = { bounds: { x, y, width: mw, height: mh }, primary: m.primary === true };
    }
  }

  const desktopId = str(raw.desktopId);
  return {
    exists: true,
    pid,
    title: str(raw.title) ?? '',
    className: str(raw.className) ?? '',
    clientArea: { width, height },
    dpi,
    minimized: raw.minimized === true,
    visible: raw.visible === true,
    toolWindow: raw.toolWindow === true,
    topmost: raw.topmost === true,
    layered: raw.layered === true,
    opacity,
    hasCaption: raw.hasCaption === true,
    foregroundHwndHex: str(raw.foregroundHwndHex) ?? '0x00000000',
    prevHwndHex: str(raw.prevHwndHex),
    nextHwndHex: str(raw.nextHwndHex),
    cursor: { x: cursorX, y: cursorY },
    processName: str(raw.processName),
    processStartedAt: str(raw.processStartedAt),
    exePath: str(raw.exePath),
    exeVersion: str(raw.exeVersion),
    integrity,
    monitor,
    ...(desktopId === null ? {} : { desktopId }),
  };
}

export function parseProcessFacts(raw: unknown): ProcessFacts | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const pid = record.pid;
  const processName = record.processName;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof processName !== 'string' || processName === '') return null;
  const parentPid =
    typeof record.parentPid === 'number' && Number.isInteger(record.parentPid)
      ? record.parentPid
      : null;
  return {
    pid,
    parentPid,
    processName,
    executablePath: typeof record.executablePath === 'string' ? record.executablePath : null,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : null,
  };
}

/**
 * 常驻 PowerShell 只读查询宿主。
 *
 * - 懒启动：首次 `query` 才 `spawn`，等待 `{"ready":true}`（含一次 `Add-Type` 编译）。
 * - 就绪预算默认 10 s，可用 `readyTimeoutMs` 注入；首次失败（含超时）后重启
 *   一次，仍失败抛 `WindowQueryHostError`。
 * - 请求预算默认 10 s（与就绪预算一致，覆盖冷机首请求），可用 `timeoutMs` 注入；
 *   请求串行：一个 in-flight 请求；超时即销毁宿主并重启重试一次，仍失败抛错。
 * - 输出按行解析，跳过非 JSON 行（PowerShell 可能向 stdout 写 CLIXML 进度块）。
 * - 编码：宿主声明 UTF-8 输出（脚本开头设 `[Console]::OutputEncoding`）。某行含
 *   U+FFFD 且原始字节非法时记一条诊断，不改变控制流。
 */
export class Win32Query implements WindowQueryBackend {
  private host: ChildProcessWithoutNullStreams | undefined;
  private starting: Promise<void> | undefined;
  private decoder = new StringDecoder('utf8');
  private buffer = '';
  /** 与 `buffer` 对齐的原始字节，只用于判定某行是否真是合法 UTF-8。 */
  private raw: Buffer = Buffer.alloc(0);
  private decodeIssues = 0;
  private readonly utf8Validator = new TextDecoder('utf-8', { fatal: true });
  private readonly pending = new Map<string, PendingRequest>();
  private readyResolve: ((ok: boolean) => void) | undefined;
  /** 最近一次启动失败的原因（超时/退出码/stderr 尾部），只用于错误信息。 */
  private lastHostFailure = '';
  private seq = 0;
  private disposed = false;

  constructor(
    private readonly options: {
      /** 每次查询的预算；默认 10 s（`DEFAULT_QUERY_TIMEOUT_MS`），可注入。 */
      timeoutMs?: number;
      /** 宿主等待 `{"ready":true}` 的预算；默认 10 s，测试可注入。 */
      readyTimeoutMs?: number;
      powershellPath?: string;
      /** 宿主启动失败后是否允许重启一次；默认 true。 */
      retryOnFailure?: boolean;
      /** 替换内联宿主脚本（测试注入假宿主用），默认 `HOST_SCRIPT`。 */
      hostScript?: string;
      /** 接收宿主输出解码诊断；默认写 stderr。不影响控制流。 */
      onDiagnostic?: (message: string) => void;
    } = {},
  ) {}

  async query(hwndHex: string): Promise<WindowFacts | null> {
    if (this.disposed) return null;
    // 非 Windows 是平台不可用，不是宿主故障，保持原有降级语义。
    if (process.platform !== 'win32') return null;

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this.ensureHost();
      } catch (error) {
        if (this.disposed) return null;
        throw error;
      }

      const id = `q${++this.seq}`;
      try {
        const response = await this.request({ id, op: 'query', hwnd: hwndHex }, timeoutMs);
        if (response.error !== undefined) return null;
        const result = response.result;
        if (result === null || typeof result !== 'object') return null;
        return toFacts(result as Record<string, unknown>);
      } catch (error) {
        if (this.disposed) return null;
        if (!(error instanceof HostRequestTimeoutError)) return null;
        if (attempt === 2) {
          throw new WindowQueryHostError(
            `win32-query: query host did not answer within ${timeoutMs} ms ` +
              `after ${attempt} attempts (host restarted once)`,
            attempt,
            timeoutMs,
          );
        }
        this.options.onDiagnostic?.(
          `win32-query: 首个请求超时（${timeoutMs} ms），重启宿主后重试一次`,
        );
      }
    }
    return null;
  }

  /** Structured read-only process list for launcher/process-tree correlation. */
  async queryProcesses(): Promise<readonly ProcessFacts[] | null> {
    if (this.disposed) return null;
    if (process.platform !== 'win32') return null;

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this.ensureHost();
      } catch (error) {
        if (this.disposed) return null;
        throw error;
      }

      const id = `p${++this.seq}`;
      try {
        const response = await this.request({ id, op: 'processes' }, timeoutMs);
        if (response.error !== undefined) return null;
        const result = response.result;
        const list = Array.isArray(result) ? result : result === null ? [] : [result];
        const facts: ProcessFacts[] = [];
        for (const entry of list) {
          const parsed = parseProcessFacts(entry);
          if (parsed !== null) facts.push(parsed);
        }
        return facts;
      } catch (error) {
        if (this.disposed) return null;
        if (!(error instanceof HostRequestTimeoutError)) return null;
        if (attempt === 2) {
          throw new WindowQueryHostError(
            `win32-query: process query host did not answer within ${timeoutMs} ms ` +
              `after ${attempt} attempts (host restarted once)`,
            attempt,
            timeoutMs,
          );
        }
        this.options.onDiagnostic?.(
          `win32-query: 首个进程查询超时（${timeoutMs} ms），重启宿主后重试一次`,
        );
      }
    }
    return null;
  }

  async close(): Promise<void> {
    this.disposed = true;
    this.teardown(new Error('query host closed'));
  }

  /* ---------------------------------------------------------------- internals */

  private ensureHost(): Promise<void> {
    if (this.host !== undefined && this.host.exitCode === null) return Promise.resolve();
    if (this.starting !== undefined) return this.starting;
    this.starting = this.startHostWithRetry().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /** 启动宿主；首次失败（含就绪超时）后清理并重启一次，仍失败抛明确错误。 */
  private async startHostWithRetry(): Promise<void> {
    const readyTimeoutMs = this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const attempts = this.options.retryOnFailure === false ? 1 : 2;
    this.lastHostFailure = '';

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (this.disposed) break;
      const ok = await this.spawnHost(readyTimeoutMs);
      if (ok) return;
      // 宿主已被 kill 或自行退出：清空 host/pending/ready，避免下一次启动读到旧状态。
      this.teardown(new Error('query host not ready'));
    }

    throw new WindowQueryHostError(
      `win32-query: query host did not become ready within ${readyTimeoutMs} ms ` +
        `after ${attempts} attempt(s)` +
        (this.lastHostFailure === '' ? '' : `; last failure: ${this.lastHostFailure}`),
      attempts,
      readyTimeoutMs,
    );
  }

  private spawnHost(readyTimeoutMs: number): Promise<boolean> {
    if (process.platform !== 'win32') return Promise.resolve(false);

    const { promise, resolve } = Promise.withResolvers<boolean>();
    let settled = false;
    let readyTimer: NodeJS.Timeout | undefined;
    let stderrTail = '';
    const onReady = (ok: boolean): void => {
      settle(ok, ok ? '' : 'host closed before ready');
    };
    const settle = (ok: boolean, failure = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      if (!ok) this.lastHostFailure = failure === '' ? 'host not ready' : failure;
      if (this.readyResolve === onReady) this.readyResolve = undefined;
      resolve(ok);
    };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        this.options.powershellPath ?? 'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          encodedHostCommand(this.options.hostScript ?? HOST_SCRIPT),
        ],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
    } catch (error) {
      settle(false, `spawn failed: ${error instanceof Error ? error.message : String(error)}`);
      return promise;
    }

    readyTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 进程可能已退出。
      }
      settle(false, `no ready signal within ${readyTimeoutMs} ms`);
    }, readyTimeoutMs);
    readyTimer.unref?.();

    this.host = child;
    this.readyResolve = onReady;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.raw = Buffer.alloc(0);
    this.decodeIssues = 0;

    child.stdout.on('data', (chunk: Buffer) => {
      // 重启后旧宿主的迟到输出必须丢弃，不能污染新宿主的行缓冲或就绪信号。
      if (this.host === child) this.onData(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      // 只读查询的诊断输出不进入控制流，但保留尾部用于启动失败的报告。
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-400);
    });
    child.on('error', (error: Error) => {
      settle(false, `host failed to start: ${error.message}`);
      // 只有仍是当前宿主时才清空，避免迟到的事件误杀重启后的新宿主。
      if (this.host === child) this.teardown(new Error('query host failed to start'));
    });
    child.on('exit', () => {
      const detail = stderrTail
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .pop();
      settle(
        false,
        detail === undefined || detail === ''
          ? 'host exited before ready'
          : `host exited: ${detail}`,
      );
      if (this.host === child) this.teardown(new Error('query host exited'));
    });
    return promise;
  }

  private onData(chunk: Buffer): void {
    this.raw = this.raw.length === 0 ? chunk : Buffer.concat([this.raw, chunk]);
    this.buffer += this.decoder.write(chunk);
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);

      // '\n' 不会出现在多字节 UTF-8 序列内部，按字节切行与按文本切行始终对齐。
      const newlineAt = this.raw.indexOf(0x0a);
      const rawLine = newlineAt === -1 ? this.raw : this.raw.subarray(0, newlineAt);
      this.raw = newlineAt === -1 ? Buffer.alloc(0) : this.raw.subarray(newlineAt + 1);

      // 替换字符 + 原始字节非法 = 宿主没按 UTF-8 输出（多半是代码页不匹配）。
      // 只记诊断，不改变控制流：该行照旧尝试解析，后续行照旧处理。
      if (line.includes('\uFFFD') && !this.isValidUtf8(rawLine)) this.reportDecodeIssue(rawLine);
      if (line.startsWith('{')) this.onLine(line);

      index = this.buffer.indexOf('\n');
    }
  }

  private isValidUtf8(bytes: Buffer): boolean {
    try {
      this.utf8Validator.decode(bytes);
      return true;
    } catch {
      return false;
    }
  }

  private reportDecodeIssue(rawLine: Buffer): void {
    if (this.decodeIssues >= 5) return;
    this.decodeIssues += 1;
    const preview = rawLine.subarray(0, 120).toString('hex');
    const message =
      `win32-query: 宿主输出含非法 UTF-8 字节（第 ${this.decodeIssues} 次），` + `raw=${preview}`;
    if (this.options.onDiagnostic !== undefined) {
      this.options.onDiagnostic(message);
      return;
    }
    process.stderr.write(`${message}\n`);
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object') return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (message.ready === true) {
      this.readyResolve?.(true);
      this.readyResolve = undefined;
      return;
    }

    const id = message.id;
    if (typeof id !== 'string') return;
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(message);
  }

  private request(body: HostRequest, timeoutMs: number): Promise<Record<string, unknown>> {
    const host = this.host;
    if (host === undefined || host.exitCode !== null) {
      return Promise.reject(new Error('query host is not running'));
    }
    const id = body.id;
    if (typeof id !== 'string') return Promise.reject(new Error('request needs an id'));

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // 宿主可能已卡死：销毁后由调用方重启重试，避免请求永久堆积。
        const error = new HostRequestTimeoutError(`query host timed out after ${timeoutMs} ms`);
        this.teardown(error);
        reject(error);
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        host.stdin.write(`${JSON.stringify(body)}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private teardown(reason: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.pending.clear();
    this.readyResolve?.(false);
    this.readyResolve = undefined;

    const host = this.host;
    this.host = undefined;
    if (host !== undefined) {
      try {
        host.stdin.end();
      } catch {
        // 管道可能已关闭。
      }
      try {
        host.kill();
      } catch {
        // 进程可能已退出。
      }
    }
  }
}
