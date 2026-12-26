import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { type BigIntStats, constants, realpathSync, statSync } from 'node:fs';
import { access, type FileHandle, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  type HostExecutableIdentity,
  type ProcessResult,
  redactSensitiveText,
  sanitizeProcessEnv,
} from '../../contracts/host.js';
import { errno, localFdPath, openRegular, sameInode } from './host-paths.js';

const SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin';
const DESKTOP_ENV = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_TYPE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CURRENT_DESKTOP',
  'DBUS_SESSION_BUS_ADDRESS',
] as const;
const LOADER_ENV = /^(?:LD_|DYLD_|BASH_ENV$|ENV$|NODE_OPTIONS$|NODE_PATH$|GCONV_PATH$)/i;
const PIPE_DRAIN_MS = 500;

export function childEnvironment(
  extra?: Readonly<Record<string, string | undefined>>,
  desktop = false,
) {
  // Inherited provider credentials and loader hooks are neither system nor
  // desktop connection metadata. Never pass the host's env to spawn().
  const filtered =
    extra === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(extra).filter(
            ([key, value]) => !LOADER_ENV.test(key) && !value?.includes('\0'),
          ),
        );
  const env = sanitizeProcessEnv(process.env, filtered);
  env.PATH =
    env.PATH?.split(':')
      .filter((entry) => isAbsolute(entry))
      .join(':') || SYSTEM_PATH;
  if (desktop) {
    for (const key of DESKTOP_ENV) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
  }
  return env;
}

export function desktopHelper(name: string): string {
  for (const dir of SYSTEM_PATH.split(':')) {
    try {
      const file = realpathSync.native(`${dir}/${name}`);
      const stats = statSync(file);
      if (stats.isFile() && (stats.mode & 0o111) !== 0) return file;
    } catch (error) {
      if (errno(error) !== 'ENOENT' && errno(error) !== 'ENOTDIR') throw error;
    }
  }
  throw unavailable(
    `剪贴板工具 ${name} 不可用；请安装 ${name.startsWith('wl-') ? 'wl-clipboard' : 'xclip'}`,
  );
}

export function unavailable(message: string, cause?: unknown): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, message, { cause });
}

function refused(executable: string, cause?: unknown): CapyAgentError {
  return new CapyAgentError(
    ERROR.DEVICE_COMMAND_REFUSED,
    `可执行文件未获授权、已变更或不可执行：${executable}`,
    {
      detail: 'executable_not_allowed',
      cause,
    },
  );
}

type PinnedExecutable = { readonly path: string; readonly identity: BigIntStats; hash?: string };

function sameExecutable(before: BigIntStats, after: BigIntStats): boolean {
  return (
    sameInode(before, after) &&
    before.ctimeNs === after.ctimeNs &&
    before.mtimeNs === after.mtimeNs &&
    before.size === after.size
  );
}

export class LinuxExecutables {
  private readonly paths = new Map<string, PinnedExecutable>();
  private readonly names = new Map<string, PinnedExecutable | null>();

  constructor(
    private readonly workspace: string,
    allowed: readonly string[],
  ) {
    for (const entry of allowed) {
      if (entry.trim() === '' || entry.includes('\0')) throw refused(entry);
      const input = resolve(workspace, entry);
      let path: string;
      let stat: BigIntStats;
      try {
        path = realpathSync.native(input);
        stat = statSync(path, { bigint: true });
      } catch (error) {
        if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR') continue;
        throw error;
      }
      if (!stat.isFile() || (stat.mode & 0o111n) === 0n) continue;
      const pin = this.paths.get(path) ?? { path, identity: stat };
      this.paths.set(path, pin);
      this.paths.set(input, pin);
      for (const name of [basename(input), basename(path)]) {
        const previous = this.names.get(name);
        this.names.set(name, previous === undefined || previous === pin ? pin : null);
      }
    }
  }

  async withExecutable<T>(
    input: string,
    fn: (pin: PinnedExecutable, file: FileHandle) => Promise<T>,
  ): Promise<T> {
    const explicit = input.includes('/');
    const resolved = explicit ? resolve(this.workspace, input) : input;
    const pin = explicit ? this.paths.get(resolved) : this.names.get(resolved);
    if (pin == null) throw refused(input);
    let file: FileHandle | undefined;
    try {
      try {
        if (explicit && (await realpath(resolved)) !== pin.path) throw refused(input);
        file = await openRegular(pin.path, input);
        if (!sameExecutable(pin.identity, await file.stat({ bigint: true }))) throw refused(input);
        await access(localFdPath(file), constants.X_OK);
      } catch (error) {
        if (error instanceof CapyAgentError && error.code === ERROR.DEVICE_COMMAND_REFUSED)
          throw error;
        throw refused(input, error);
      }
      return await fn(pin, file);
    } finally {
      await file?.close();
    }
  }

  async identity(input: string): Promise<HostExecutableIdentity> {
    return this.withExecutable(input, async (pin, file) => {
      if (pin.hash === undefined) {
        const hash = createHash('sha256');
        for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes);
        if (!sameExecutable(pin.identity, await file.stat({ bigint: true }))) throw refused(input);
        pin.hash = hash.digest('hex');
      }
      return { realPath: pin.path, sha256: pin.hash };
    });
  }
}

// Only the original foreground process and the group it created are owned by
// this executor. A user-authorized program is not prevented from using setsid().
function signalGroup(child: ChildProcess, signal: 'SIGKILL' | 0): boolean {
  if (child.pid === undefined) return false;
  try {
    return process.kill(-child.pid, signal);
  } catch (error) {
    if (errno(error) === 'ESRCH') return false;
    throw error;
  }
}

// Pipe EOF can precede a descendant's exit, and redirected children need not
// hold a pipe at all. Probe the original group without sending another signal.
async function waitForGroupExit(child: ChildProcess): Promise<void> {
  const deadline = performance.now() + PIPE_DRAIN_MS;
  for (let backoff = 1; ; backoff = Math.min(32, backoff * 2)) {
    if (!signalGroup(child, 0)) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(backoff, remaining));
  }

  // A container's PID 1 may leave dead orphans unreaped indefinitely. Only
  // inspect procfs on this slow path; zombies cannot perform further work.
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    let stat: string;
    try {
      stat = await readFile(`/proc/${entry}/stat`, 'utf8');
    } catch (error) {
      if (errno(error) === 'ENOENT' || errno(error) === 'ESRCH') continue;
      throw error;
    }
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ', 3);
    if (Number(group) === child.pid && state !== 'Z' && state !== 'X') {
      throw new Error('Linux 进程组仍有未退出的成员');
    }
  }
}

class Tail {
  private chunks: Buffer[] = [];
  private head = 0;
  private stored = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (chunk.length >= this.limit) {
      this.truncated ||= this.stored > 0 || chunk.length > this.limit;
      this.chunks = [chunk.subarray(-this.limit)];
      this.head = 0;
      this.stored = this.limit;
      return;
    }
    this.chunks.push(chunk);
    this.stored += chunk.length;
    let excess = this.stored - this.limit;
    if (excess <= 0) return;
    this.truncated = true;
    this.stored = this.limit;
    while (excess > 0) {
      const first = this.chunks[this.head];
      if (first === undefined) break;
      if (first.length > excess) {
        this.chunks[this.head] = first.subarray(excess);
        break;
      }
      excess -= first.length;
      this.head += 1;
    }
    if (this.head > 128 && this.head * 2 >= this.chunks.length) {
      this.chunks.splice(0, this.head);
      this.head = 0;
    }
  }

  bytes(): Buffer {
    if (this.chunks.length - this.head === 1) return this.chunks[this.head] as Buffer;
    return Buffer.concat(this.head === 0 ? this.chunks : this.chunks.slice(this.head), this.stored);
  }
}

function decodeTail(buffer: Buffer, limit: number, omittedPrefix: boolean): string {
  let start = Math.max(0, buffer.length - limit);
  if (start > 0 || omittedPrefix) {
    while (start < buffer.length && (buffer.readUInt8(start) & 0xc0) === 0x80) start += 1;
  }
  return buffer.toString('utf8', start);
}

function captureText(tail: Tail, limit: number, fullLimit: number | undefined, redact: boolean) {
  const raw = tail.bytes();
  const max = Math.max(limit, fullLimit ?? 0);
  const rawText = decodeTail(raw, max, tail.truncated);
  const text = redact ? redactSensitiveText(rawText) : rawText;
  const bytes = text === rawText ? raw : Buffer.from(text, 'utf8');
  const clip = (cap: number) => ({
    text: bytes.length <= cap ? text : decodeTail(bytes, cap, tail.truncated),
    truncated: tail.truncated || bytes.length > cap,
  });
  return { preview: clip(limit), full: fullLimit === undefined ? undefined : clip(fullLimit) };
}

export function clampPositive(
  value: number | undefined,
  ceiling: number,
  fallback = ceiling,
): number {
  return Math.min(ceiling, Math.max(1, Math.trunc(value ?? fallback)));
}

type Command = {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fd?: number;
  readonly signal?: AbortSignal | undefined;
};

type CaptureOptions = Command & {
  readonly timeoutMs: number;
  readonly limit: number;
  readonly fullLimit?: number;
  readonly redact?: boolean;
};

function spawnCommand(command: Command, stdio: ('ignore' | 'pipe')[]): ChildProcess {
  return spawn(command.fd === undefined ? command.executable : '/proc/self/fd/3', command.args, {
    detached: true,
    shell: false,
    argv0: command.executable,
    env: command.env,
    ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
    // Inheriting the inspected fd makes exec use the approved inode even if
    // its directory entry is replaced, including for a shebang interpreter.
    stdio: command.fd === undefined ? stdio : [...stdio, command.fd],
  });
}

export async function captureProcess(options: CaptureOptions): Promise<ProcessResult> {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: 0,
      timedOut: false,
      cancelled: true,
      ...(options.fullLimit === undefined
        ? {}
        : { full: { stdout: '', stderr: '', truncated: false } }),
    };
  }
  const start = performance.now();
  const max = Math.max(options.limit, options.fullLimit ?? 0);
  const stdout = new Tail(max);
  const stderr = new Tail(max);
  let child: ChildProcess;
  try {
    child = spawnCommand(options, ['ignore', 'pipe', 'pipe']);
  } catch (error) {
    throw unavailable('无法启动 Linux 进程', error);
  }
  child.stdout?.on('data', (data: Buffer) => stdout.push(data));
  child.stderr?.on('data', (data: Buffer) => stderr.push(data));
  const done = Promise.withResolvers<void>();
  let processError: unknown;
  let cleanupError: unknown;
  let status: 'timeout' | 'cancelled' | undefined;
  let drain: NodeJS.Timeout | undefined;
  let groupSignalled = false;
  const stopGroup = () => {
    if (drain !== undefined) return;
    try {
      groupSignalled = signalGroup(child, 'SIGKILL');
    } catch (error) {
      cleanupError = error;
    }
    drain = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      cleanupError ??= new Error('子进程的输出管道没有关闭');
      // Do not hold the CLI open forever if an external session escaped the group.
      child.unref();
      done.resolve();
    }, PIPE_DRAIN_MS);
  };
  const stop = (reason: 'timeout' | 'cancelled') => {
    if (status !== undefined) return;
    status = reason;
    stopGroup();
  };
  const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
  child.once('error', (error) => {
    processError = error;
  });
  child.once('exit', () => {
    clearTimeout(timer);
    // Background children can hold stdout/stderr open after their leader exits.
    // Stop the group on exit, not on close (which is waiting for those pipes).
    stopGroup();
  });
  child.once('close', () => done.resolve());
  const abort =
    options.signal === undefined
      ? undefined
      : addAbortListener(options.signal, () => stop('cancelled'));
  try {
    await done.promise;
  } finally {
    clearTimeout(timer);
    clearTimeout(drain);
    abort?.[Symbol.dispose]();
  }
  if (groupSignalled && cleanupError === undefined) {
    try {
      await waitForGroupExit(child);
    } catch (error) {
      cleanupError = error;
    }
  }
  if (cleanupError !== undefined)
    throw unavailable('无法确认 Linux 进程组和输出已收敛', cleanupError);
  if (processError !== undefined && status === undefined)
    throw unavailable('无法运行 Linux 进程', processError);
  const out = captureText(stdout, options.limit, options.fullLimit, options.redact ?? true);
  const err = captureText(stderr, options.limit, options.fullLimit, options.redact ?? true);
  return {
    exitCode: child.exitCode,
    stdout: out.preview.text,
    stderr: err.preview.text,
    truncated: out.preview.truncated || err.preview.truncated,
    durationMs: Math.round(performance.now() - start),
    timedOut: status === 'timeout',
    cancelled: status === 'cancelled',
    ...(out.full === undefined || err.full === undefined
      ? {}
      : {
          full: {
            stdout: out.full.text,
            stderr: err.full.text,
            truncated: out.full.truncated || err.full.truncated,
          },
        }),
  };
}

export async function launchDetached(command: Command): Promise<number | undefined> {
  if (command.signal?.aborted)
    throw new CapyAgentError(ERROR.DEVICE_CANCELLED, '已取消启动 Linux 应用');
  let child: ChildProcess;
  try {
    child = spawnCommand(command, ['ignore', 'ignore', 'ignore']);
  } catch (error) {
    throw unavailable('无法启动 Linux 应用', error);
  }
  const started = Promise.withResolvers<void>();
  child.once('spawn', () => started.resolve());
  child.once('error', started.reject);
  try {
    await started.promise;
    if (command.signal?.aborted) {
      const closed = Promise.withResolvers<void>();
      child.once('close', closed.resolve);
      signalGroup(child, 'SIGKILL');
      await closed.promise;
      command.signal.throwIfAborted();
    }
  } catch (error) {
    if (command.signal?.aborted)
      throw new CapyAgentError(ERROR.DEVICE_CANCELLED, '已取消启动 Linux 应用', { cause: error });
    throw unavailable('无法启动 Linux 应用', error);
  } finally {
    child.unref();
  }
  return child.pid;
}

export async function setClipboard(
  command: Command,
  text: string,
  timeoutMs: number,
): Promise<void> {
  // A clipboard selection has a long-lived owner. wl-copy and xclip set up
  // that owner themselves; only the bounded transfer/startup is awaited here.
  let child: ChildProcess;
  try {
    child = spawnCommand(command, ['pipe', 'ignore', 'ignore']);
  } catch (error) {
    throw unavailable('无法启动剪贴板写入工具', error);
  }
  const done = Promise.withResolvers<void>();
  let error: unknown;
  let timedOut = false;
  child.once('error', (cause) => {
    error = cause;
  });
  child.once('close', () => done.resolve());
  child.stdin?.on('error', (cause) => {
    error = cause;
  });
  child.stdin?.end(text);
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      signalGroup(child, 'SIGKILL');
    } catch (cause) {
      error = cause;
    }
    child.stdin?.destroy();
    child.unref();
    done.resolve();
  }, timeoutMs);
  try {
    await done.promise;
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) throw new CapyAgentError(ERROR.DEVICE_TIMEOUT, '剪贴板写入超时', { cause: error });
  if (error !== undefined || child.exitCode !== 0)
    throw unavailable('剪贴板写入失败；请检查当前图形会话权限', error);
}
