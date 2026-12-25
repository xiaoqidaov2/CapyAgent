import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { type Dirent, realpathSync, type Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, dirname, join, posix, relative, resolve, sep, win32 } from 'node:path';
import process from 'node:process';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  CLIPBOARD_WRITE_LIMIT,
  DESTRUCTIVE_PATTERNS,
  type DeleteResult,
  type DirEntry,
  type FileReadResult,
  type FileStatResult,
  type HostExecutableIdentity,
  type HostPolicy,
  type HostPort,
  type LaunchResult,
  LIST_DIR_MAX_ENTRIES,
  type ListDirResult,
  type MakeDirResult,
  type MoveResult,
  PATCH_MAX_BYTES,
  type PatchResult,
  type ProcessRequest,
  type ProcessResult,
  READ_FILE_DEFAULT_BYTES,
  READ_FILE_MAX_BYTES,
  redactSensitiveText,
  SEARCH_DEFAULT_MAX_RESULTS,
  SEARCH_MATCH_MAX_CHARS,
  SEARCH_MAX_FILE_BYTES,
  SEARCH_MAX_FILES_SCANNED,
  SEARCH_MAX_RESULTS,
  SEARCH_PATTERN_MAX_CHARS,
  type SearchFilesResult,
  type SearchMatch,
  SHELL_OUTPUT_LIMIT_BYTES,
  SHELL_TIMEOUT_CEILING_MS,
  type ShellResult,
} from '../../contracts/host.js';
import { runProcess as runOwnedProcess } from './process-job.js';

/**
 * Windows 通用执行层（TRD §5.13、PRD §5.2）。
 *
 * 「手和脚」：启动程序、跑命令、读写文件、系统级输入、剪贴板。游戏动作层只作用于
 * 一个已绑定窗口；这一层作用于整台电脑。
 *
 * 三条硬约束在本文件内部执行，即使护栏漏了也不越界：
 *   1. 路径围栏 —— 目标 `realpath` 后必须落在 `policy.allowedRoots` 之内；不存在时
 *      先解析最近的已存在祖先，再把剩余路径拼回去。拒绝 `..`、root 外绝对路径、
 *      符号链接逃逸与 `\\.\` 设备路径。
 *   2. 命令约束 —— 超时上限 120s、stdout/stderr 各 16 KB、破坏性模式直接拒绝。
 *   3. 前台输入 —— `osClick` / `osKey` 必须有构造时注入的显式授权回调，否则拒绝。
 *
 * 不使用 shell 拼接启动参数；`launch` 的参数数组原样交给 `spawn`。
 */

export type PowerShellResult = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type WindowsHostOptions = {
  readonly policy: HostPolicy;
  /**
   * 前台输入授权。返回 true 才允许 `osClick` / `osKey`；没有回调视为未授权。
   * 由组合根在用户明确同意前台操作时注入。
   */
  readonly foregroundConsent?: () => boolean | Promise<boolean>;
  /** 测试接缝：替身 PowerShell 执行器；不传则真的启动 `powershell.exe`。 */
  readonly runPowerShell?: (script: string, stdin?: string) => Promise<PowerShellResult>;
};

const DEVICE_PATH_PREFIX = /^[\\/]{2}[.?][\\/]/;
const WINDOWS_STYLE = /^[A-Za-z]:[\\/]|^\\\\/;
const WINDOWS = process.platform === 'win32';
const POWER_SHELL_TIMEOUT_MS = 15_000;

function isRecordNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function foldPath(value: string): string {
  return WINDOWS || WINDOWS_STYLE.test(value) ? value.toLowerCase() : value;
}

/** Canonical comparison form: symlinks resolved by caller, trailing sep stripped, Windows folded. */
function canonicalPath(value: string): string {
  if (WINDOWS_STYLE.test(value)) {
    const normalized = win32.normalize(value).toLowerCase();
    return /^[a-z]:\\$/u.test(normalized) ? normalized : normalized.replace(/\\+$/u, '');
  }
  const normalized = posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const child = canonicalPath(foldPath(candidate));
  const parent = canonicalPath(foldPath(root));
  if (child === parent) return true;
  const sepChar = WINDOWS_STYLE.test(root) || (WINDOWS && root.includes('\\')) ? '\\' : '/';
  const prefix = parent.endsWith(sepChar) ? parent : `${parent}${sepChar}`;
  return child.startsWith(prefix);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return max;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function pathEscape(target: string, why: string): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_PATH_ESCAPE, `${why}: ${target}`, {
    detail: 'out_of_root',
  });
}

function patchFailed(
  detail: 'patch_not_found' | 'patch_ambiguous' | 'patch_too_large',
  message: string,
): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_PATCH_FAILED, message, { detail });
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  for (;;) {
    index = haystack.indexOf(needle, index);
    if (index === -1) return count;
    count += 1;
    index += needle.length;
  }
}

/** Lines in `text`; a trailing newline does not create an extra empty line. */
function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 0;
  let index = 0;
  for (;;) {
    const next = text.indexOf('\n', index);
    if (next === -1) return lines + 1;
    lines += 1;
    index = next + 1;
    if (index === text.length) return lines;
  }
}

/** Atomic write: temp file in the target directory, then rename over the target. */
async function atomicWrite(target: string, data: Buffer): Promise<void> {
  const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  await fsp.writeFile(temp, data, { flag: 'wx' });
  try {
    await fsp.rename(temp, target);
  } catch (error) {
    await fsp.rm(temp, { force: true });
    throw error;
  }
}

/** Glob → RegExp for `**`, `*` and `?` over `/`-separated relative paths. */
export function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/');
  let source = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized.charAt(index);
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        index += 1;
        if (normalized[index + 1] === '/') {
          index += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`);
}

type Quantifier = { readonly unbounded: boolean };

function quantifierAt(source: string, index: number): Quantifier | undefined {
  const char = source.charAt(index);
  if (char === '*' || char === '+') return { unbounded: true };
  if (char === '?') return { unbounded: false };
  if (char !== '{') return undefined;
  const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(index));
  if (match === null) return undefined;
  return { unbounded: match[2] === '' };
}

/**
 * 拒绝模型可控正则里的常见病态结构（ReDoS）。
 *
 * 这是保守白名单而不是完整证明：长度上限、反向引用、环视、以及「带无限量词的
 * 分组再被无限量词修饰」或「带分支的分组被无限量词修饰」都直接拒绝。合法但被误拒
 * 的表达式会得到明确错误，而不是让主进程卡死。
 */
export function assertSafeSearchPattern(pattern: string): void {
  const unsafe = (reason: string): never => {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unsafe search pattern: ${reason}`, {
      detail: 'search_pattern',
    });
  };
  if (pattern.length > SEARCH_PATTERN_MAX_CHARS) {
    unsafe(`too long (max ${SEARCH_PATTERN_MAX_CHARS} characters)`);
  }
  if (/\\(?:[1-9]|k<)/.test(pattern)) unsafe('backreferences are not allowed');
  if (/\(\?<?[=!]/.test(pattern)) unsafe('lookarounds are not allowed');

  const groups: { unbounded: boolean; alternation: boolean }[] = [];
  let inClass = false;
  let escaped = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') {
      inClass = true;
      continue;
    }
    if (char === '(') {
      groups.push({ unbounded: false, alternation: false });
      continue;
    }
    if (char === '|') {
      const group = groups.at(-1);
      if (group !== undefined) group.alternation = true;
      continue;
    }
    if (char === ')') {
      const group = groups.pop();
      if (group === undefined) continue;
      const quantifier = quantifierAt(pattern, index + 1);
      if (quantifier?.unbounded && (group.unbounded || group.alternation)) {
        unsafe('nested or ambiguous unbounded quantifier');
      }
      if (quantifier?.unbounded) {
        const parent = groups.at(-1);
        if (parent !== undefined) parent.unbounded = true;
      }
      continue;
    }
    const quantifier = quantifierAt(pattern, index);
    if (quantifier?.unbounded) {
      const group = groups.at(-1);
      if (group !== undefined) group.unbounded = true;
    }
  }
}

/** Text files never contain a NUL byte in their first block; binaries almost always do. */
function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8192).includes(0);
}

function commandRefused(command: string, why: string): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `${why}: ${command}`, {
    detail: 'destructive_pattern',
  });
}

function executableRefused(executable: string): CapyAgentError {
  return new CapyAgentError(
    ERROR.DEVICE_COMMAND_REFUSED,
    `executable is not in the allow list: ${executable}`,
    { detail: 'executable_not_allowed' },
  );
}

function inputUnavailable(message: string, cause?: unknown): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, message, { cause });
}

/**
 * 解析最近一个已存在的祖先，再把不存在的尾段拼回去。
 * 这样 `root/new/deep/file.txt` 在文件尚未创建时也能得到稳定的真实路径。
 */
async function resolveThroughExistingPrefix(target: string): Promise<string> {
  let current = target;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await fsp.realpath(current);
      return missing.length === 0 ? real : join(real, ...missing);
    } catch (error) {
      if (!isRecordNotFound(error)) throw error;
      const parent = dirname(current);
      if (parent === current) return target;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/** Tail-preserving bounded collector: previews keep the end where errors live. */
class ByteCollector {
  private chunks: Buffer[] = [];
  private stored = 0;
  private overflowed = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0 || this.limit <= 0) return;
    if (chunk.length >= this.limit) {
      this.overflowed = true;
      this.chunks = [Buffer.from(chunk.subarray(chunk.length - this.limit))];
      this.stored = this.limit;
      return;
    }
    this.chunks.push(Buffer.from(chunk));
    this.stored += chunk.length;
    if (this.stored > this.limit) {
      this.overflowed = true;
      let drop = this.stored - this.limit;
      while (drop > 0 && this.chunks.length > 0) {
        const head = this.chunks[0]!;
        if (head.length <= drop) {
          drop -= head.length;
          this.stored -= head.length;
          this.chunks.shift();
        } else {
          this.chunks[0] = Buffer.from(head.subarray(drop));
          this.stored -= drop;
          drop = 0;
        }
      }
    }
  }

  get truncated(): boolean {
    return this.overflowed;
  }

  text(): string {
    return redactSensitiveText(Buffer.concat(this.chunks).toString('utf8'));
  }
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (WINDOWS) {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => undefined);
    killer.unref();
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // The process is already gone.
    }
  }
}

const SEND_KEYS_MODIFIERS: Record<string, string> = {
  ctrl: '^',
  control: '^',
  alt: '%',
  shift: '+',
};

const SEND_KEYS_NAMED: Record<string, string> = {
  enter: 'ENTER',
  return: 'ENTER',
  tab: 'TAB',
  esc: 'ESC',
  escape: 'ESC',
  space: ' ',
  backspace: 'BACKSPACE',
  delete: 'DELETE',
  insert: 'INSERT',
  home: 'HOME',
  end: 'END',
  pageup: 'PGUP',
  pagedown: 'PGDN',
  up: 'UP',
  down: 'DOWN',
  left: 'LEFT',
  right: 'RIGHT',
};

function escapeSendKeysToken(token: string): string {
  const lower = token.toLowerCase();
  const modifier = SEND_KEYS_MODIFIERS[lower];
  if (modifier !== undefined) return modifier;
  const named = SEND_KEYS_NAMED[lower];
  if (named !== undefined) return `{${named}}`;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return `{${lower.toUpperCase()}}`;
  if (token.length === 1) {
    return '+^%~(){}[]'.includes(token) ? `{${token}}` : token;
  }
  throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unsupported key token: ${token}`);
}

function sendKeysSequence(keys: readonly string[]): string {
  const normalized = keys.map(escapeSendKeysToken);
  const modifiers = normalized.filter((value) => ['^', '%', '+'].includes(value)).join('');
  const rest = normalized.filter((value) => !['^', '%', '+'].includes(value)).join('');
  return `${modifiers}${rest}`;
}

function powershellPrelude(): string {
  return `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8`;
}

function mouseClickScript(x: number, y: number, button: 'left' | 'right' | 'middle'): string {
  const down = button === 'left' ? '0x0002' : button === 'right' ? '0x0008' : '0x0020';
  const up = button === 'left' ? '0x0004' : button === 'right' ? '0x0010' : '0x0040';
  return `${powershellPrelude()}
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class CapyAgentMouse {
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public MOUSEINPUT mi;
  }
  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  public static void Click(int x, int y) {
    var screen = System.Windows.Forms.SystemInformation.VirtualScreen;
    if (x < screen.Left || y < screen.Top || x >= screen.Left + screen.Width || y >= screen.Top + screen.Height) {
      Environment.Exit(3);
    }
    double nx = (x - screen.Left) * 65535.0 / Math.Max(1, screen.Width - 1);
    double ny = (y - screen.Top) * 65535.0 / Math.Max(1, screen.Height - 1);
    var inputs = new INPUT[4];
    inputs[0].type = 0;
    inputs[0].mi.dx = (int)Math.Round(nx);
    inputs[0].mi.dy = (int)Math.Round(ny);
    inputs[0].mi.dwFlags = 0x0001 | 0x8000 | 0x4000;
    inputs[1] = inputs[0];
    inputs[1].mi.dwFlags = ${down}u;
    inputs[2] = inputs[0];
    inputs[2].mi.dwFlags = ${up}u;
    inputs[3] = inputs[0];
    inputs[3].mi.dwFlags = 0x0001 | 0x8000 | 0x4000;
    if (SendInput(3, inputs, Marshal.SizeOf(typeof(INPUT))) != 3) {
      Environment.Exit(4);
    }
  }
}
"@
[CapyAgentMouse]::Click(${x}, ${y})
`;
}

function sendKeysScript(keys: readonly string[]): string {
  const sequence = sendKeysSequence(keys).replace(/'/g, "''");
  return `${powershellPrelude()}
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${sequence}')
`;
}

function clipboardReadScript(): string {
  return `${powershellPrelude()}
$text = Get-Clipboard -Raw
if ($null -eq $text) { $text = '' }
[Console]::Out.Write($text)
`;
}

function clipboardWriteScript(): string {
  return `${powershellPrelude()}
$text = [Console]::In.ReadToEnd()
Set-Clipboard -Value $text
`;
}

export class WindowsHost implements HostPort {
  private readonly policy: HostPolicy;
  private readonly roots: readonly string[];
  private readonly timeoutCeilingMs: number;
  private readonly outputLimitBytes: number;
  private readonly foregroundConsent: (() => boolean | Promise<boolean>) | undefined;
  private readonly powerShellRunner:
    | ((script: string, stdin?: string) => Promise<PowerShellResult>)
    | undefined;

  constructor(options: WindowsHostOptions) {
    this.policy = options.policy;
    this.roots = options.policy.allowedRoots.map((root) => {
      const absolute = resolve(root);
      try {
        return realpathSync.native(absolute);
      } catch {
        return absolute;
      }
    });
    this.timeoutCeilingMs = clamp(
      options.policy.shellTimeoutCeilingMs ?? SHELL_TIMEOUT_CEILING_MS,
      1,
      SHELL_TIMEOUT_CEILING_MS,
    );
    this.outputLimitBytes = clamp(
      options.policy.outputLimitBytes ?? SHELL_OUTPUT_LIMIT_BYTES,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    this.foregroundConsent = options.foregroundConsent;
    this.powerShellRunner = options.runPowerShell;
  }

  /** Relative file actions start at the run's cwd, not blindly at process.cwd(). */
  private resolveInput(target: string): string {
    return resolve(this.policy.cwd ?? process.cwd(), target);
  }

  /* ------------------------------------------------------------- fence */

  /**
   * 路径围栏：返回可安全使用的真实路径。设备路径、root 外路径、符号链接逃逸
   * 一律 `DEVICE_PATH_ESCAPE` / `out_of_root`。
   */
  async fencePath(target: string): Promise<string> {
    if (target.trim() === '') throw pathEscape(target, 'empty path');
    if (DEVICE_PATH_PREFIX.test(target)) {
      throw pathEscape(target, 'device paths are not allowed');
    }
    const absolute = this.resolveInput(target);
    const real = await resolveThroughExistingPrefix(absolute);
    for (const root of this.roots) {
      if (isWithinRoot(real, root)) return real;
    }
    throw pathEscape(target, 'path is outside every allowed root');
  }

  private async assertNotSymlink(target: string): Promise<void> {
    try {
      const stats = await fsp.lstat(target);
      if (stats.isSymbolicLink()) throw pathEscape(target, 'write does not follow symlinks');
    } catch (error) {
      if (isRecordNotFound(error)) return;
      throw error;
    }
  }

  /* ------------------------------------------------------------- launch */

  /**
   * Resolve an allow-listed executable to a trusted absolute real path. A bare
   * name never searches PATH: it resolves to an explicit absolute allow-list entry
   * (or against the trusted cwd when the allow-list entry is itself bare).
   */
  private async resolveLaunchExecutable(executable: string): Promise<string> {
    const allowed = this.policy.allowedExecutables;
    if (allowed.length === 0 || executable.trim() === '' || executable.includes('\0')) {
      throw executableRefused(executable);
    }
    const hasSeparator = executable.includes('/') || executable.includes('\\');
    if (!hasSeparator) {
      const wanted = foldPath(basename(executable));
      const absoluteEntry = allowed.find(
        (entry) =>
          (entry.includes('/') || entry.includes('\\')) && foldPath(basename(entry)) === wanted,
      );
      if (absoluteEntry !== undefined) {
        return resolveThroughExistingPrefix(this.resolveInput(absoluteEntry));
      }
      const bareEntry = allowed.find(
        (entry) => !entry.includes('/') && !entry.includes('\\') && foldPath(entry) === wanted,
      );
      if (bareEntry === undefined) throw executableRefused(executable);
      return resolveThroughExistingPrefix(this.resolveInput(bareEntry));
    }

    const requested = await resolveThroughExistingPrefix(this.resolveInput(executable));
    for (const entry of allowed) {
      if (!entry.includes('/') && !entry.includes('\\')) continue;
      const allowedPath = await resolveThroughExistingPrefix(this.resolveInput(entry));
      if (canonicalPath(allowedPath) === canonicalPath(requested)) return requested;
    }
    throw executableRefused(executable);
  }

  async launch(args: {
    executable: string;
    args?: readonly string[];
    cwd?: string;
  }): Promise<LaunchResult> {
    const executable = await this.resolveLaunchExecutable(args.executable);
    const childArgs = args.args === undefined ? [] : [...args.args];
    const launchCwd = args.cwd === undefined ? this.policy.cwd : this.resolveInput(args.cwd);
    const options = {
      detached: true,
      stdio: 'ignore' as const,
      windowsHide: false,
      ...(launchCwd === undefined ? {} : { cwd: launchCwd }),
    };
    let child: ChildProcess;
    try {
      child = spawn(executable, childArgs, options);
    } catch (error) {
      throw inputUnavailable(`failed to launch ${args.executable}`, error);
    }
    const {
      promise: spawned,
      resolve: onSpawned,
      reject: onLaunchError,
    } = Promise.withResolvers<void>();
    child.once('spawn', () => onSpawned());
    child.once('error', (error) => {
      onLaunchError(inputUnavailable(`failed to launch ${args.executable}`, error));
    });
    await spawned;
    child.unref();
    return { pid: child.pid, executable: args.executable };
  }

  /** Canonical real path + SHA-256 bound into exact command rules. */
  async executableIdentity(args: { executable: string }): Promise<HostExecutableIdentity> {
    const realPath = await this.resolveLaunchExecutable(args.executable);
    const bytes = await fsp.readFile(realPath);
    return {
      realPath,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  /* -------------------------------------------------------------- shell */

  private assertCommandAllowed(command: string): void {
    if (command.trim() === '') throw commandRefused(command, 'empty command');
    const haystack = command.toLowerCase();
    for (const entry of DESTRUCTIVE_PATTERNS) {
      if (haystack.includes(entry.pattern)) throw commandRefused(command, entry.why);
    }
  }

  async runShell(args: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<ShellResult> {
    this.assertCommandAllowed(args.command);
    if (args.signal?.aborted === true) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        truncated: false,
        durationMs: 0,
        timedOut: false,
        cancelled: true,
      };
    }
    const timeoutMs = clamp(args.timeoutMs ?? this.timeoutCeilingMs, 1, this.timeoutCeilingMs);
    const started = Date.now();
    const stdout = new ByteCollector(this.outputLimitBytes);
    const stderr = new ByteCollector(this.outputLimitBytes);
    const options: SpawnOptions = {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // cmd parses the command line itself; Node's default quoting would escape
      // the inner quotes of e.g. `node -e "..."` and change the command.
      windowsVerbatimArguments: WINDOWS,
      ...(WINDOWS ? {} : { detached: true }),
      cwd:
        args.cwd === undefined ? (this.policy.cwd ?? process.cwd()) : this.resolveInput(args.cwd),
    };
    const command = WINDOWS
      ? {
          file: process.env.ComSpec ?? 'cmd.exe',
          // Extra outer quotes: cmd strips exactly one pair, keeping the command's
          // own quoting intact (otherwise `"C:\Program Files\..."` is split).
          argv: ['/d', '/s', '/c', `"${args.command}"`],
        }
      : { file: '/bin/sh', argv: ['-c', args.command] };

    let child: ChildProcess;
    try {
      child = spawn(command.file, command.argv, options);
    } catch (error) {
      throw inputUnavailable(`failed to start shell: ${args.command}`, error);
    }
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    let timedOut = false;
    let cancelled = false;
    let spawnError: Error | undefined;
    const { promise: closed, resolve: onClosed } = Promise.withResolvers<void>();
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      onClosed();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // A grandchild can keep the pipes open after the shell dies; do not wait
      // forever for `close` once the timeout already fired.
      graceTimer = setTimeout(finish, 2_000);
      graceTimer.unref();
    }, timeoutMs);
    const onAbort = (): void => {
      cancelled = true;
      killTree(child);
      graceTimer = setTimeout(finish, 2_000);
      graceTimer.unref();
    };
    if (args.signal !== undefined) {
      if (args.signal.aborted) onAbort();
      else args.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', (error) => {
      spawnError = error;
      finish();
    });
    child.on('close', finish);
    await closed;
    if (args.signal !== undefined) args.signal.removeEventListener('abort', onAbort);
    const pid = child.pid;
    if (!WINDOWS && pid !== undefined) {
      // Reap descendants that survived the shell in this owned process group.
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Already empty.
      }
    }

    if (spawnError !== undefined && !timedOut && !cancelled) {
      throw inputUnavailable(`failed to run shell: ${args.command}`, spawnError);
    }
    return {
      exitCode: child.exitCode ?? null,
      stdout: stdout.text(),
      stderr: stderr.text(),
      truncated: stdout.truncated || stderr.truncated,
      durationMs: Math.max(0, Date.now() - started),
      timedOut,
      cancelled,
    };
  }

  /* ------------------------------------------------------------ process */

  /**
   * Structured process (no shell): real executable path, separate argv, cleaned
   * environment and owned process-tree cleanup. The caller already authorized
   * the exact effect; path/executable fences still run here.
   */
  async runProcess(args: ProcessRequest): Promise<ProcessResult> {
    const executable = await this.resolveLaunchExecutable(args.exe);
    const cwd = args.cwd === undefined ? this.policy.cwd : await this.fencePath(args.cwd);
    return runOwnedProcess({
      ...args,
      exe: executable,
      ...(cwd === undefined ? {} : { cwd }),
    });
  }

  /* --------------------------------------------------------------- files */

  async statPath(args: { path: string }): Promise<FileStatResult> {
    if (DEVICE_PATH_PREFIX.test(args.path)) {
      throw pathEscape(args.path, 'device paths are not allowed');
    }
    const real = await this.fencePath(args.path);
    let stats: Stats;
    try {
      stats = await fsp.stat(real);
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `path does not exist: ${args.path}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    return {
      path: real,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
    };
  }

  async readFile(args: {
    path: string;
    maxBytes?: number;
    offset?: number;
    limit?: number;
  }): Promise<FileReadResult> {
    const real = await this.fencePath(args.path);
    const limitBytes = clamp(args.maxBytes ?? READ_FILE_DEFAULT_BYTES, 1, READ_FILE_MAX_BYTES);
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(real, 'r');
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `file does not exist: ${args.path}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    try {
      const stats = await handle.stat();
      if (stats.isDirectory()) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `not a file: ${args.path}`);
      }
      const buffer = Buffer.alloc(limitBytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const pastLimit = bytesRead > limitBytes;
      const data = buffer.subarray(0, Math.min(bytesRead, limitBytes));
      const text = data.toString('utf8');

      if (args.offset === undefined && args.limit === undefined) {
        const totalLines = countLines(text);
        return {
          content: text,
          bytes: data.length,
          truncated: pastLimit || data.length < stats.size,
          realPath: real,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          totalLines,
          startLine: 1,
          endLine: totalLines,
        };
      }

      const lines = text.length === 0 ? [] : text.split('\n');
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      const start = args.offset ?? 0;
      const end = args.limit === undefined ? undefined : start + args.limit;
      const selected = lines.slice(start, end);
      const content = selected.join('\n');
      const truncated =
        pastLimit || data.length < stats.size || (end !== undefined && end < lines.length);
      return {
        content,
        bytes: Buffer.byteLength(content, 'utf8'),
        truncated,
        realPath: real,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        totalLines: lines.length,
        startLine: start + 1,
        endLine: start + selected.length,
      };
    } finally {
      await handle.close();
    }
  }

  async writeFile(args: {
    path: string;
    content: string;
    encoding?: 'utf8' | 'base64';
  }): Promise<void> {
    const requested = this.resolveInput(args.path);
    if (DEVICE_PATH_PREFIX.test(args.path)) {
      throw pathEscape(args.path, 'device paths are not allowed');
    }
    await this.assertNotSymlink(requested);
    const real = await this.fencePath(args.path);
    const data =
      args.encoding === 'base64'
        ? Buffer.from(args.content, 'base64')
        : Buffer.from(args.content, 'utf8');
    await fsp.writeFile(real, data, { flag: 'w' });
  }

  async applyPatch(args: {
    path: string;
    oldText: string;
    newText: string;
    replaceAll?: boolean;
  }): Promise<PatchResult> {
    const requested = this.resolveInput(args.path);
    if (DEVICE_PATH_PREFIX.test(args.path)) {
      throw pathEscape(args.path, 'device paths are not allowed');
    }
    await this.assertNotSymlink(requested);
    const real = await this.fencePath(args.path);
    const stats = await fsp.stat(real).catch((error: unknown) => {
      if (isRecordNotFound(error)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `file does not exist: ${args.path}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    });
    if (!stats.isFile()) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `not a file: ${args.path}`);
    }
    if (stats.size > PATCH_MAX_BYTES) {
      throw patchFailed(
        'patch_too_large',
        `file is ${stats.size} bytes; applyPatch is limited to ${PATCH_MAX_BYTES}`,
      );
    }
    const original = await fsp.readFile(real);
    if (looksBinary(original)) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `refusing to patch binary file: ${args.path}`,
      );
    }
    const text = original.toString('utf8');
    const matches = countOccurrences(text, args.oldText);
    if (matches === 0) {
      throw patchFailed('patch_not_found', `oldText was not found in ${args.path}`);
    }
    if (matches > 1 && args.replaceAll !== true) {
      throw patchFailed(
        'patch_ambiguous',
        `oldText matches ${matches} places in ${args.path}; add surrounding context or set replaceAll`,
      );
    }
    const next =
      args.replaceAll === true
        ? text.split(args.oldText).join(args.newText)
        : `${text.slice(0, text.indexOf(args.oldText))}${args.newText}${text.slice(
            text.indexOf(args.oldText) + args.oldText.length,
          )}`;
    await atomicWrite(requested, Buffer.from(next, 'utf8'));
    const updated = await fsp.stat(requested);
    return {
      path: args.path,
      replacements: args.replaceAll === true ? matches : 1,
      bytes: updated.size,
      mtimeMs: updated.mtimeMs,
    };
  }

  async deletePath(args: { path: string }): Promise<DeleteResult> {
    const requested = this.resolveInput(args.path);
    if (DEVICE_PATH_PREFIX.test(args.path)) {
      throw pathEscape(args.path, 'device paths are not allowed');
    }
    await this.fencePath(requested);
    let stats: Stats;
    try {
      stats = await fsp.lstat(requested);
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `path does not exist: ${args.path}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      await fsp.unlink(requested);
      return { path: args.path, kind: 'link' };
    }
    if (stats.isDirectory()) {
      try {
        await fsp.rmdir(requested);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') {
          throw new CapyAgentError(
            ERROR.CONTRACT_PARAM_INVALID,
            `directory is not empty (deletePath never removes a tree): ${args.path}`,
            { cause: error },
          );
        }
        throw error;
      }
      return { path: args.path, kind: 'directory' };
    }
    await fsp.unlink(requested);
    return { path: args.path, kind: 'file' };
  }

  async movePath(args: { from: string; to: string }): Promise<MoveResult> {
    if (DEVICE_PATH_PREFIX.test(args.from) || DEVICE_PATH_PREFIX.test(args.to)) {
      throw pathEscape(args.from, 'device paths are not allowed');
    }
    const from = this.resolveInput(args.from);
    const to = this.resolveInput(args.to);
    if (foldPath(from) === foldPath(to)) return { from: args.from, to: args.to };
    await this.assertNotSymlink(from);
    await this.assertNotSymlink(to);
    await this.fencePath(from);
    await this.fencePath(to);
    try {
      await fsp.stat(from);
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `path does not exist: ${args.from}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    try {
      await fsp.lstat(to);
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `destination already exists: ${args.to}`,
      );
    } catch (error) {
      if (!isRecordNotFound(error)) throw error;
    }
    try {
      await fsp.rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `destination directory does not exist: ${args.to}`,
          { cause: error },
        );
      }
      throw error;
    }
    return { from: args.from, to: args.to };
  }

  async makeDir(args: { path: string }): Promise<MakeDirResult> {
    const requested = this.resolveInput(args.path);
    if (DEVICE_PATH_PREFIX.test(args.path)) {
      throw pathEscape(args.path, 'device paths are not allowed');
    }
    await this.assertNotSymlink(requested);
    await this.fencePath(requested);
    try {
      const stats = await fsp.stat(requested);
      if (!stats.isDirectory()) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `not a directory: ${args.path}`);
      }
      return { path: args.path, created: false };
    } catch (error) {
      if (!isRecordNotFound(error)) throw error;
    }
    await fsp.mkdir(requested, { recursive: true });
    return { path: args.path, created: true };
  }

  async searchFiles(args: {
    path: string;
    glob?: string;
    pattern?: string;
    maxResults?: number;
  }): Promise<SearchFilesResult> {
    const root = await this.fencePath(args.path);
    const rootStats = await fsp.stat(root).catch((error: unknown) => {
      if (isRecordNotFound(error)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `path does not exist: ${args.path}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    });
    if (!rootStats.isDirectory()) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `not a directory: ${args.path}`);
    }
    const maxResults = clamp(args.maxResults ?? SEARCH_DEFAULT_MAX_RESULTS, 1, SEARCH_MAX_RESULTS);
    const glob = args.glob === undefined ? undefined : globToRegExp(args.glob);
    let pattern: RegExp | undefined;
    if (args.pattern !== undefined) {
      assertSafeSearchPattern(args.pattern);
      try {
        pattern = new RegExp(args.pattern);
      } catch (error) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `invalid search pattern: ${args.pattern}`,
          { cause: error },
        );
      }
    }
    const matches: SearchMatch[] = [];
    let filesScanned = 0;
    let filesSkipped = 0;
    let truncated = false;
    const pending = [root];
    while (pending.length > 0) {
      if (filesScanned >= SEARCH_MAX_FILES_SCANNED || matches.length >= maxResults) {
        truncated = true;
        break;
      }
      const dir = pending.pop();
      if (dir === undefined) break;
      let entries: Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        filesSkipped += 1;
        continue;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          filesSkipped += 1;
          continue;
        }
        if (entry.isDirectory()) {
          if (entry.name === '.git' || entry.name === 'node_modules') {
            filesSkipped += 1;
            continue;
          }
          pending.push(join(dir, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        filesScanned += 1;
        if (filesScanned > SEARCH_MAX_FILES_SCANNED) {
          truncated = true;
          break;
        }
        const full = join(dir, entry.name);
        const rel = relative(root, full).split(sep).join('/');
        if (glob !== undefined && !glob.test(rel)) continue;
        if (pattern === undefined) {
          matches.push({ path: rel, line: 1, text: '' });
          if (matches.length >= maxResults) {
            truncated = true;
            break;
          }
          continue;
        }
        let stats: Stats;
        try {
          stats = await fsp.stat(full);
        } catch {
          filesSkipped += 1;
          continue;
        }
        if (stats.size > SEARCH_MAX_FILE_BYTES) {
          filesSkipped += 1;
          continue;
        }
        let buffer: Buffer;
        try {
          buffer = await fsp.readFile(full);
        } catch {
          filesSkipped += 1;
          continue;
        }
        if (looksBinary(buffer)) {
          filesSkipped += 1;
          continue;
        }
        const lines = buffer.toString('utf8').split('\n');
        for (let index = 0; index < lines.length; index += 1) {
          const raw = lines[index];
          if (raw === undefined) continue;
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
          if (!pattern.test(line)) continue;
          const text = line.trim().slice(0, SEARCH_MATCH_MAX_CHARS);
          matches.push({ path: rel, line: index + 1, text });
          if (matches.length >= maxResults) {
            truncated = true;
            break;
          }
        }
        if (matches.length >= maxResults) break;
      }
    }
    return { matches, truncated, filesScanned, filesSkipped };
  }

  async listDir(args: { path: string; maxEntries?: number }): Promise<ListDirResult> {
    const real = await this.fencePath(args.path);
    const limit = clamp(args.maxEntries ?? LIST_DIR_MAX_ENTRIES, 1, LIST_DIR_MAX_ENTRIES);
    let dirents: Dirent[];
    try {
      dirents = await fsp.readdir(real, { withFileTypes: true });
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `directory does not exist: ${args.path}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    const sorted = [...dirents].sort((left, right) => left.name.localeCompare(right.name));
    const page = sorted.slice(0, limit);
    const entries: DirEntry[] = [];
    for (const dirent of page) {
      const full = join(real, dirent.name);
      let bytes = 0;
      let modifiedAt = new Date(0).toISOString();
      try {
        const stats = await fsp.lstat(full);
        bytes = stats.isFile() ? stats.size : 0;
        modifiedAt = stats.mtime.toISOString();
      } catch {
        // A racing delete keeps the entry visible with zeroed metadata.
      }
      entries.push({
        name: dirent.name,
        kind: dirent.isFile() ? 'file' : dirent.isDirectory() ? 'directory' : 'other',
        bytes,
        modifiedAt,
      });
    }
    return { entries, truncated: sorted.length > limit };
  }

  /* ------------------------------------------------------- system input */

  private async requireForeground(action: string): Promise<void> {
    const consent = this.foregroundConsent;
    let granted = false;
    if (consent !== undefined) {
      try {
        granted = await consent();
      } catch {
        granted = false;
      }
    }
    if (!granted) {
      throw new CapyAgentError(
        ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
        `${action} needs explicit foreground consent`,
      );
    }
  }

  async osClick(args: {
    x: number;
    y: number;
    button?: 'left' | 'right' | 'middle';
  }): Promise<void> {
    await this.requireForeground('osClick');
    if (!Number.isInteger(args.x) || !Number.isInteger(args.y) || args.x < 0 || args.y < 0) {
      throw new CapyAgentError(
        ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS,
        `bad screen point: ${args.x},${args.y}`,
      );
    }
    const result = await this.runPowerShellScript(
      mouseClickScript(args.x, args.y, args.button ?? 'left'),
    );
    if (result.exitCode === 3) {
      throw new CapyAgentError(
        ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS,
        `point is outside every display: ${args.x},${args.y}`,
      );
    }
    if (result.exitCode !== 0) {
      throw inputUnavailable(`osClick failed: ${result.stderr.trim()}`);
    }
  }

  async osKey(args: { keys: readonly string[] }): Promise<void> {
    await this.requireForeground('osKey');
    if (args.keys.length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'osKey needs at least one key');
    }
    const result = await this.runPowerShellScript(sendKeysScript(args.keys));
    if (result.exitCode !== 0) {
      throw inputUnavailable(`osKey failed: ${result.stderr.trim()}`);
    }
  }

  async clipboardRead(): Promise<string> {
    const result = await this.runPowerShellScript(clipboardReadScript());
    if (result.exitCode !== 0) {
      throw inputUnavailable(`clipboard read failed: ${result.stderr.trim()}`);
    }
    return result.stdout;
  }

  async clipboardWrite(args: { text: string }): Promise<void> {
    if (args.text.length > CLIPBOARD_WRITE_LIMIT) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `clipboard text exceeds ${CLIPBOARD_WRITE_LIMIT} characters`,
      );
    }
    const result = await this.runPowerShellScript(clipboardWriteScript(), args.text);
    if (result.exitCode !== 0) {
      throw inputUnavailable(`clipboard write failed: ${result.stderr.trim()}`);
    }
  }

  /* ---------------------------------------------------------- powershell */

  private async runPowerShellScript(script: string, stdin?: string): Promise<PowerShellResult> {
    if (this.powerShellRunner !== undefined) {
      return stdin === undefined
        ? this.powerShellRunner(script)
        : this.powerShellRunner(script, stdin);
    }
    return defaultPowerShell(script, stdin);
  }
}

async function defaultPowerShell(script: string, stdin?: string): Promise<PowerShellResult> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const stdout = new ByteCollector(SHELL_OUTPUT_LIMIT_BYTES);
  const stderr = new ByteCollector(SHELL_OUTPUT_LIMIT_BYTES);
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  if (stdin !== undefined) {
    child.stdin.write(stdin, 'utf8');
  }
  child.stdin.end();

  let timedOut = false;
  let spawnError: Error | undefined;
  const { promise: closed, resolve: onClosed } = Promise.withResolvers<void>();
  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    onClosed();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, POWER_SHELL_TIMEOUT_MS);
  child.on('error', (error) => {
    spawnError = error;
    finish();
  });
  child.on('close', finish);
  await closed;
  if (spawnError !== undefined) throw inputUnavailable('failed to start powershell', spawnError);
  if (timedOut) throw inputUnavailable('powershell timed out');
  return { exitCode: child.exitCode ?? null, stdout: stdout.text(), stderr: stderr.text() };
}
