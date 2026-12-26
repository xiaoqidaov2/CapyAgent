import { type ChildProcess, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  isCredentialEnvName,
  PROCESS_OUTPUT_LIMIT_BYTES,
  PROCESS_TIMEOUT_CEILING_MS,
  type ProcessRequest,
  type ProcessResult,
  redactSensitiveText,
  sanitizeProcessEnv,
  TOOL_FULL_OUTPUT_MAX_BYTES,
} from '../../contracts/host.js';

/**
 * Owned structured process execution (0.2.0, T14).
 *
 * - `exe` and `argv` are separate; no shell parsing is ever involved.
 * - The environment is an allow-list (TEMP/TMP/PATH/SystemRoot/...) with
 *   credential-looking keys stripped, never a copy of the host environment.
 * - POSIX runs in its own process group; Windows wraps the child in a Job Object
 *   whose kill-on-close limit is installed before the target is created. Only
 *   the tree started by this call is cleaned up.
 * - stdout/stderr previews keep the tail (last <=16 KiB) because failures and
 *   stack traces live there; a bounded full copy is kept for artifacts.
 */

export const MAX_PROCESS_TIMEOUT_MS = PROCESS_TIMEOUT_CEILING_MS;
export const DEFAULT_KILL_GRACE_MS = 350;

export { isCredentialEnvName, sanitizeProcessEnv };

export type ResolveExecutableOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly allowedExecutables?: readonly string[];
};

function canonicalKey(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function isRegularExecutable(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (process.platform !== 'win32') await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathExts(env: Readonly<Record<string, string | undefined>>): string[] {
  if (process.platform !== 'win32') return [''];
  const raw = env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  return ['', ...raw.split(';').filter((entry) => entry.length > 0)];
}

function isUnsafeShellShim(candidate: string): boolean {
  if (process.platform !== 'win32') return false;
  return /\.(?:bat|cmd|ps1|vbs|js|wsf)$/i.test(candidate);
}

async function searchPath(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<string[]> {
  const pathValue = env.PATH ?? env.Path ?? '';
  const dirs = pathValue
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);
  const found: string[] = [];
  for (const dir of dirs) {
    const baseDir = path.isAbsolute(dir) ? dir : path.resolve(cwd, dir);
    for (const ext of pathExts(env)) {
      const candidate = path.join(baseDir, name + ext);
      if (await isRegularExecutable(candidate)) {
        try {
          found.push(await realpath(candidate));
        } catch {
          found.push(path.resolve(candidate));
        }
      }
    }
    if (found.length > 0 && process.platform !== 'win32') {
      // POSIX: stop at the first matching PATH directory like execvp.
      break;
    }
  }
  return [...new Set(found.map(canonicalKey))];
}

/**
 * Resolve an executable to an absolute real path. Bare names search PATH and are
 * rejected when ambiguous or when the result is a shell shim. `allowedExecutables`
 * is an exact canonical allow-list; an empty list denies everything.
 */
export async function resolveProcessExecutable(
  exe: string,
  options: ResolveExecutableOptions = {},
): Promise<string> {
  if (exe.trim() === '' || exe.includes('\0')) {
    throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, 'executable is empty or invalid', {
      detail: 'executable_not_allowed',
    });
  }
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const hasSeparator = exe.includes('/') || exe.includes('\\') || path.isAbsolute(exe);
  let candidates: string[];
  if (hasSeparator) {
    const requested = path.isAbsolute(exe) ? exe : path.resolve(cwd, exe);
    if (!(await isRegularExecutable(requested))) {
      throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `executable not found: ${exe}`, {
        detail: 'executable_not_allowed',
      });
    }
    candidates = [await realpath(requested)];
  } else {
    candidates = await searchPath(exe, env, cwd);
    if (candidates.length === 0) {
      throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `executable not found: ${exe}`, {
        detail: 'executable_not_allowed',
      });
    }
    if (candidates.length > 1) {
      throw new CapyAgentError(
        ERROR.DEVICE_COMMAND_REFUSED,
        `ambiguous executable in PATH: ${exe}`,
        { detail: 'executable_not_allowed' },
      );
    }
  }
  const resolved = candidates[0]!;
  if (isUnsafeShellShim(resolved)) {
    throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `shell shim refused: ${exe}`, {
      detail: 'executable_not_allowed',
    });
  }
  if (options.allowedExecutables !== undefined) {
    if (options.allowedExecutables.length === 0) {
      throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `executable not allowed: ${exe}`, {
        detail: 'executable_not_allowed',
      });
    }
    const allowed = new Set<string>();
    for (const entry of options.allowedExecutables) {
      const normalized = entry.trim();
      if (normalized === '') continue;
      if (path.isAbsolute(normalized) || normalized.includes('/') || normalized.includes('\\')) {
        try {
          allowed.add(canonicalKey(await realpath(path.resolve(cwd, normalized))));
        } catch {
          allowed.add(canonicalKey(path.resolve(cwd, normalized)));
        }
      } else {
        for (const candidate of await searchPath(normalized, env, cwd)) {
          allowed.add(candidate);
        }
      }
    }
    if (!allowed.has(canonicalKey(resolved))) {
      throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `executable not allowed: ${exe}`, {
        detail: 'executable_not_allowed',
      });
    }
  }
  return resolved;
}

/** Keep the last `limit` bytes of a stream without unbounded buffering. */
class TailBuffer {
  private chunks: Buffer[] = [];
  private stored = 0;
  private overflowed = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0 || this.limit <= 0) return;
    if (chunk.length >= this.limit) {
      this.overflowed = true;
      this.chunks = [Buffer.from(chunk.subarray(chunk.length - this.limit))];
      this.stored = this.chunks[0]!.length;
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
          const next = head.subarray(drop);
          this.stored -= drop;
          this.chunks[0] = Buffer.from(next);
          drop = 0;
        }
      }
    }
  }

  get truncated(): boolean {
    return this.overflowed;
  }

  get bytes(): number {
    return this.overflowed ? this.limit + 1 : this.stored;
  }

  text(): string {
    if (this.chunks.length === 0) return '';
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return PROCESS_TIMEOUT_CEILING_MS;
  return Math.min(Math.max(Math.trunc(value), 1), PROCESS_TIMEOUT_CEILING_MS);
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  // This delay is awaited inside killTree while the child may already be gone;
  // unref'ing it lets the event loop exit with the promise pending.
  setTimeout(resolve, ms);
  return promise;
}

/** Linux /proc descendant scan; returns empty on other platforms. */
export async function collectDescendantPids(rootPid: number): Promise<number[]> {
  if (process.platform !== 'linux') return [];
  let entries: string[];
  try {
    entries = await readdir('/proc');
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const statText = await readFile(`/proc/${entry}/stat`, 'utf8');
      const close = statText.lastIndexOf(')');
      if (close < 0) continue;
      const rest = statText.slice(close + 2).split(' ');
      const ppid = Number(rest[1]);
      if (!Number.isFinite(ppid)) continue;
      const list = children.get(ppid) ?? [];
      list.push(pid);
      children.set(ppid, list);
    } catch {
      // Processes disappear while scanning.
    }
  }
  const out: number[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [...(children.get(rootPid) ?? [])];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone or not ours.
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') return;
  try {
    process.kill(-pid, signal);
  } catch {
    // No process group (already gone).
  }
}

async function killTree(child: ChildProcess, graceMs: number): Promise<number[]> {
  const pid = child.pid;
  if (pid === undefined) return [];
  const descendants = await collectDescendantPids(pid);
  const pids = [pid, ...descendants];
  if (process.platform === 'win32') {
    const { promise: killed, resolve: onKilled } = Promise.withResolvers<void>();
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.once('error', () => onKilled());
    killer.once('close', () => onKilled());
    await killed;
    return pids;
  }
  signalGroup(pid, 'SIGTERM');
  for (const descendant of descendants) signalPid(descendant, 'SIGTERM');
  await delay(Math.max(1, graceMs));
  signalGroup(pid, 'SIGKILL');
  for (const descendant of descendants) signalPid(descendant, 'SIGKILL');
  // Re-scan for children spawned during the grace window.
  for (const extra of await collectDescendantPids(pid)) {
    if (!pids.includes(extra)) pids.push(extra);
    signalPid(extra, 'SIGKILL');
  }
  return pids;
}

function cleanupOwnedGroup(rootPid: number): void {
  if (process.platform === 'win32') return;
  // After the direct child exits, the process group may still hold descendants
  // that this invocation owns. kill(-pid) only reaches processes in that group.
  signalGroup(rootPid, 'SIGKILL');
}

export type ProcessJobOptions = ProcessRequest & {
  readonly allowedExecutables?: readonly string[];
  readonly killGraceMs?: number;
};

type WindowsPayload = {
  readonly exe: string;
  readonly argv: readonly string[];
  readonly cwd?: string;
};

const POWERSHELL_JOB_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CapyProcessJob {
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  public static IntPtr Setup() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr ptr = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, ptr, false);
      if (!SetInformationJobObject(job, 9, ref info, (uint)size)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally {
      Marshal.FreeHGlobal(ptr);
    }
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    return job;
  }
  public static string QuoteArg(string arg) {
    if (arg.Length == 0) return "\"\"";
    if (arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return arg;
    StringBuilder sb = new StringBuilder();
    sb.Append('"');
    int backslashes = 0;
    foreach (char c in arg) {
      if (c == '\\') { backslashes++; continue; }
      if (c == '"') {
        sb.Append('\\', backslashes * 2 + 1);
        sb.Append('"');
        backslashes = 0;
        continue;
      }
      sb.Append('\\', backslashes);
      backslashes = 0;
      sb.Append(c);
    }
    sb.Append('\\', backslashes * 2);
    sb.Append('"');
    return sb.ToString();
  }
  public static string QuoteArgs(string[] args) {
    if (args == null) return "";
    string[] quoted = new string[args.Length];
    for (int i = 0; i < args.Length; i++) quoted[i] = QuoteArg(args[i]);
    return string.Join(" ", quoted);
  }
}
'@
# Compiling the JobObject helper with Add-Type on every invocation is the
# dominant cost of runProcess on Windows (seconds, worse under parallel CI
# load, where it can exceed the caller's timeout before the target even
# starts). Cache the compiled assembly under the per-user TEMP directory,
# keyed by the source hash. The cache is strictly an optimization: every
# step is guarded, nothing here may write to stdout (the target inherits
# it) or stop the target from running, and any failure falls back to the
# original in-memory compile. In particular do not queue behind another
# process's compile: the caller's timeout covers this whole wrapper, so
# waiting on a mutex turns one slow first compile into many timed-out
# targets that never start. Whoever gets the mutex populates the cache;
# everyone else compiles in memory in parallel.
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
function Test-JobType {
  try { return $null -ne ([CapyProcessJob] -as [type]) } catch { return $false }
}
function Load-JobDll([string]$path) {
  if (Test-JobType) { return $true }
  if (-not (Test-Path -LiteralPath $path)) { return $false }
  try { Add-Type -Path $path -ErrorAction Stop | Out-Null } catch { return $false }
  return (Test-JobType)
}
$jobTypeReady = $false
try {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $hash = [BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($code))).Replace('-', '').Substring(0, 16).ToLower()
  $tempRoot = if ($env:TEMP) { $env:TEMP } else { [System.IO.Path]::GetTempPath() }
  $cacheDir = Join-Path $tempRoot 'capyagent-process-job'
  $dll = Join-Path $cacheDir "CapyProcessJob-$hash.dll"
  if (Load-JobDll $dll) {
    $jobTypeReady = $true
  } else {
    $mutex = $null
    $locked = $false
    try {
      try { $mutex = New-Object System.Threading.Mutex($false, "Local\CapyAgentProcessJob-$hash") } catch { $mutex = $null }
      if ($null -ne $mutex) {
        try { $locked = $mutex.WaitOne(0) }
        catch [System.Threading.AbandonedMutexException] { $locked = $true }
        catch { $locked = $false }
      }
      if ($locked) {
        try {
          if (Load-JobDll $dll) {
            $jobTypeReady = $true
          } else {
            New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
            $tmpDll = Join-Path $cacheDir ("tmp-" + [Guid]::NewGuid().ToString('N') + '.dll')
            Add-Type -TypeDefinition $code -OutputAssembly $tmpDll -OutputType Library -ErrorAction Stop | Out-Null
            # Copy, not move: depending on the PowerShell version the
            # compile may already have loaded (and locked) the tmp file.
            # Publishing must not fail just because the source is locked,
            # and a destination another process has loaded stays as is.
            try { Copy-Item -LiteralPath $tmpDll -Destination $dll -Force -ErrorAction Stop | Out-Null } catch { }
            if (Test-JobType) { $jobTypeReady = $true }
            elseif (Load-JobDll $dll) { $jobTypeReady = $true }
            elseif (Load-JobDll $tmpDll) { $jobTypeReady = $true }
            Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
          }
        } catch {
          $jobTypeReady = Test-JobType
        }
      }
    } finally {
      if ($locked -and $null -ne $mutex) { try { $mutex.ReleaseMutex() } catch { } }
      if ($null -ne $mutex) { $mutex.Dispose() }
    }
  }
} catch {
  $jobTypeReady = Test-JobType
}
if (-not $jobTypeReady) { Add-Type -TypeDefinition $code -ErrorAction Stop | Out-Null }
# The job is cleanup insurance (kill-on-close), not a correctness gate: if
# this process already sits in a restrictive job and assignment is refused,
# still run the target; timeout/cancel reclaims the tree via taskkill /T.
$job = $null
try { $job = [CapyProcessJob]::Setup() } catch { $job = $null }
try {
  $payloadJson = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:CAPY_PROCESS_SPEC))
  $payload = $payloadJson | ConvertFrom-Json
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = [string]$payload.exe
  $argv = @()
  foreach ($a in $payload.argv) { $argv += [string]$a }
  $psi.Arguments = [CapyProcessJob]::QuoteArgs([string[]]$argv)
  if ($null -ne $payload.cwd -and [string]$payload.cwd -ne '') { $psi.WorkingDirectory = [string]$payload.cwd }
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  # Redirect all three streams and forward raw bytes. Without redirection
  # .NET starts the target with handle inheritance off, so the target only
  # receives this wrapper's standard-handle values, not duplicates of them.
  # That works when the wrapper owns a console (the target reattaches to
  # it) but our stdout/stderr are pipes created by the Node parent: the
  # values are invalid in the target, everything it writes is lost, and it
  # still exits with its real code. Redirecting makes .NET create real
  # pipes for the target; copy both concurrently (a full pipe would
  # otherwise block the target) as raw bytes so no encoding layer can
  # mangle or buffer the output.
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  # The Node parent gives the wrapper no stdin; give the target EOF too.
  try { $p.StandardInput.Close() } catch { }
  $stdoutSink = [Console]::OpenStandardOutput()
  $stderrSink = [Console]::OpenStandardError()
  $stdoutCopy = $p.StandardOutput.BaseStream.CopyToAsync($stdoutSink)
  $stderrCopy = $p.StandardError.BaseStream.CopyToAsync($stderrSink)
  $p.WaitForExit()
  $exitCode = $p.ExitCode
  # Bounded: a grandchild that inherited the pipes can hold them open past
  # the target's exit. Exiting closes the job and reclaims it, so do not
  # wait forever for EOF that only our own exit will produce.
  try {
    [System.Threading.Tasks.Task]::WaitAll(
      [System.Threading.Tasks.Task[]]@($stdoutCopy, $stderrCopy),
      5000
    ) | Out-Null
  } catch { }
  try { $stdoutSink.Flush() } catch { }
  try { $stderrSink.Flush() } catch { }
} catch {
  # Never exit 0 with empty output when the target never started: say why
  # on stderr (stdout belongs to the target) and fail.
  [Console]::Error.WriteLine('capy process wrapper: ' + $_.Exception.Message)
  exit 1
}
if ($null -ne $job) { [GC]::KeepAlive($job) }
[Console]::Out.Flush()
exit $exitCode
`;

function spawnCommand(
  exe: string,
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
): { file: string; args: string[]; options: Parameters<typeof spawn>[2] } {
  if (process.platform === 'win32') {
    const payload: WindowsPayload = { exe, argv, cwd };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    const script = Buffer.from(POWERSHELL_JOB_SCRIPT, 'utf16le').toString('base64');
    // Absolute path: the child env is sanitized and callers may narrow PATH
    // (toolchain discovery does), which must not make the wrapper itself
    // unfindable. SystemRoot comes from our own environment, not the child's.
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? process.env.windir;
    const powershell =
      systemRoot === undefined
        ? 'powershell.exe'
        : path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return {
      file: powershell,
      args: [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        script,
      ],
      options: {
        cwd,
        env: { ...env, CAPY_PROCESS_SPEC: encoded },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: false,
      },
    };
  }
  return {
    file: exe,
    args: [...argv],
    options: {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
    },
  };
}

/**
 * Run one structured process and return bounded previews plus a bounded full copy.
 * Cancellation and timeout kill only the tree this invocation created.
 */
export async function runProcess(options: ProcessJobOptions): Promise<ProcessResult> {
  const started = Date.now();
  const timeoutMs = clampTimeout(options.timeoutMs);
  const outputLimit = Math.min(
    Math.max(Math.trunc(options.outputLimitBytes ?? PROCESS_OUTPUT_LIMIT_BYTES), 1),
    Number.MAX_SAFE_INTEGER,
  );
  const fullLimit = Math.min(
    Math.max(Math.trunc(options.fullOutputLimitBytes ?? TOOL_FULL_OUTPUT_MAX_BYTES), 1),
    Number.MAX_SAFE_INTEGER,
  );
  const env = sanitizeProcessEnv(process.env, options.env ?? {});
  const cwdInput = options.cwd ?? process.cwd();
  const cwd = await realpath(cwdInput).catch(() => {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `process cwd does not exist: ${cwdInput}`,
    );
  });
  const cwdStats = await stat(cwd);
  if (!cwdStats.isDirectory()) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `process cwd is not a directory: ${cwdInput}`,
    );
  }
  const exe = await resolveProcessExecutable(options.exe, {
    env,
    cwd,
    ...(options.allowedExecutables === undefined
      ? {}
      : { allowedExecutables: options.allowedExecutables }),
  });

  if (options.signal?.aborted === true) {
    return {
      exitCode: null,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: 0,
      timedOut: false,
      cancelled: true,
      full: { stdout: '', stderr: '', truncated: false },
      cleanedPids: [],
    };
  }

  const stdoutPreview = new TailBuffer(outputLimit);
  const stderrPreview = new TailBuffer(outputLimit);
  const stdoutFull = new TailBuffer(fullLimit);
  const stderrFull = new TailBuffer(fullLimit);

  const command = spawnCommand(exe, options.argv ?? [], cwd, env);
  let child: ChildProcess;
  try {
    child = spawn(command.file, command.args, command.options);
  } catch (error) {
    throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, `failed to spawn ${options.exe}`, {
      cause: error,
    });
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutPreview.push(chunk);
    stdoutFull.push(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrPreview.push(chunk);
    stderrFull.push(chunk);
  });
  // 'close' normally implies both pipes ended, but the terminate grace
  // timer can finish first while buffered output is still in flight;
  // returning then would report empty stdout for a target that did run.
  const streamsEnded = Promise.all(
    [child.stdout, child.stderr].map(
      (stream) =>
        new Promise<void>((resolveStream) => {
          if (stream === null || stream.readableEnded || stream.destroyed) resolveStream();
          else {
            stream.once('end', resolveStream);
            stream.once('close', resolveStream);
            stream.once('error', resolveStream);
          }
        }),
    ),
  );

  let timedOut = false;
  let cancelled = false;
  let spawnError: Error | undefined;
  let cleanedPids: number[] = [];
  let killPromise: Promise<unknown> | undefined;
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
  const terminate = (): void => {
    if (killPromise === undefined) {
      killPromise = killTree(child, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS).then((pids) => {
        cleanedPids = [...new Set([...cleanedPids, ...pids])];
      });
    }
    graceTimer = setTimeout(finish, 2_000);
    graceTimer.unref();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);
  const onAbort = (): void => {
    cancelled = true;
    terminate();
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  child.on('error', (error) => {
    spawnError = error;
    finish();
  });
  child.on('close', () => {
    finish();
  });

  await closed;
  if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort);
  if (killPromise !== undefined) await killPromise;
  // Bounded drain: a grandchild holding the pipe open must not hang us.
  await Promise.race([streamsEnded, delay(1_000)]);
  const rootPid = child.pid;
  if (rootPid !== undefined) {
    cleanupOwnedGroup(rootPid);
    if (!cleanedPids.includes(rootPid)) cleanedPids.push(rootPid);
    for (const pid of await collectDescendantPids(rootPid)) {
      if (!cleanedPids.includes(pid)) cleanedPids.push(pid);
      signalPid(pid, 'SIGKILL');
    }
  }

  if (spawnError !== undefined && !timedOut && !cancelled) {
    throw new CapyAgentError(
      ERROR.DEVICE_INPUT_UNAVAILABLE,
      `failed to start ${options.exe}: ${spawnError.message}`,
      { cause: spawnError },
    );
  }

  const rawStdout = stdoutPreview.text();
  const rawStderr = stderrPreview.text();
  const fullStdout = stdoutFull.text();
  const fullStderr = stderrFull.text();
  return {
    exitCode: child.exitCode ?? null,
    stdout: redactSensitiveText(rawStdout),
    stderr: redactSensitiveText(rawStderr),
    truncated: stdoutPreview.truncated || stderrPreview.truncated,
    durationMs: Math.max(0, Date.now() - started),
    timedOut,
    cancelled,
    full: {
      stdout: redactSensitiveText(fullStdout),
      stderr: redactSensitiveText(fullStderr),
      truncated: stdoutFull.truncated || stderrFull.truncated,
    },
    cleanedPids: [...new Set(cleanedPids)],
  };
}
