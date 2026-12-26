import { randomUUID } from 'node:crypto';
import { type FileHandle, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';

/** True when a filesystem error carries the given `code` (for example `ENOENT`). */
export function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

/** fsync a directory after rename so the new dirent is durable on POSIX. */
async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch (error) {
    // Windows does not allow opening/syncing a directory handle; the rename is
    // still atomic there and the file data itself was already fsynced.
    if (
      isErrnoCode(error, 'EISDIR') ||
      isErrnoCode(error, 'EINVAL') ||
      isErrnoCode(error, 'EPERM') ||
      isErrnoCode(error, 'EACCES') ||
      isErrnoCode(error, 'ENOTSUP') ||
      isErrnoCode(error, 'EBADF')
    ) {
      return;
    }
    // Directory fsync is a best-effort durability barrier on filesystems that
    // do not support it; never turn an already-durable rename into a failure.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * TRD §9.3 commit protocol: write a sibling temp file, fsync it, then rename
 * over the target and fsync the parent directory. A crash leaves either the
 * old file or the new one, never a partially written target. The temp name
 * starts with the target basename so leftover `.tmp-*` files are attributable
 * and safe to sweep on startup.
 */
export async function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  mode?: number,
): Promise<void> {
  const directory = path.dirname(target);
  const temp = path.join(directory, `${path.basename(target)}.tmp-${randomUUID()}`);
  try {
    await mkdir(directory, { recursive: true });
    const handle = await open(temp, 'w', mode);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // On Windows, replacing an existing file can fail transiently with
    // EPERM/EACCES/EBUSY while antivirus or the indexer holds it open;
    // retry briefly instead of failing the commit. POSIX rename does not
    // produce these for a sibling temp file, so this is inert there.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, target);
        break;
      } catch (error) {
        const transient =
          isErrnoCode(error, 'EPERM') ||
          isErrnoCode(error, 'EACCES') ||
          isErrnoCode(error, 'EBUSY');
        if (!transient || attempt >= 20) throw error;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25 * (attempt + 1)));
      }
    }
    await syncDirectory(directory);
  } catch (cause) {
    await unlink(temp).catch(() => undefined);
    throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, `atomic write failed for ${target}`, {
      cause,
    });
  }
}

/**
 * Append one complete line and fsync it before resolving. The handle is opened
 * with `a` on every call: no in-memory buffer survives a crash, and the file is
 * never rewritten, so already committed lines are never lost (TRD §3.6).
 */
export async function appendLineDurable(filePath: string, line: string): Promise<void> {
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    const handle = await open(filePath, 'a');
    try {
      await handle.write(line);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (cause) {
    throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, `append failed for ${filePath}`, {
      cause,
    });
  }
}

/**
 * Per-key serial queue with a resilient tail: a rejected task is delivered to
 * its own caller, but never poisons the next task enqueued on the same key.
 */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }

  /** Wait until every currently queued task settles (including tasks added while waiting). */
  async drain(): Promise<void> {
    while (this.tails.size > 0) {
      await Promise.all([...this.tails.values()]);
    }
  }

  get activeKeys(): number {
    return this.tails.size;
  }
}

const defaultQueue = new KeyedQueue();

/** Serialize work sharing `key`; the caller receives its own exception. */
export function mutate<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return defaultQueue.run(key, fn);
}

export function drainMutations(): Promise<void> {
  return defaultQueue.drain();
}

export type DataRootLockOptions = {
  /** Name of the lock file inside the root (default `.capyagent.lock`). */
  readonly lockName?: string;
  /** Maximum time to wait for another process to release the lock. */
  readonly timeoutMs?: number;
  /** A lock older than this with no live owner is treated as stale. */
  readonly staleMs?: number;
};

type LockRecord = {
  readonly pid: number;
  readonly token: string;
  readonly createdAt: string;
};

const ROOT_LOCKS = new Map<string, Promise<void>>();

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, 'EPERM');
  }
}

async function readLockRecord(lockPath: string): Promise<LockRecord | undefined> {
  try {
    const parsed = JSON.parse(await readFile(lockPath, 'utf8')) as Partial<LockRecord>;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.token === 'string' &&
      typeof parsed.createdAt === 'string'
    ) {
      return parsed as LockRecord;
    }
  } catch {
    // Malformed/torn lock file: let mtime decide staleness below.
  }
  return undefined;
}

async function isStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  const record = await readLockRecord(lockPath);
  if (record !== undefined) {
    if (record.pid === process.pid) return false;
    if (!isProcessAlive(record.pid)) return true;
    try {
      const info = await stat(lockPath);
      return Date.now() - info.mtimeMs > staleMs;
    } catch {
      return false;
    }
  }
  try {
    const info = await stat(lockPath);
    return Date.now() - info.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

async function acquireFileLock(
  lockPath: string,
  options: { timeoutMs: number; staleMs: number },
): Promise<string> {
  const token = randomUUID();
  const deadline = Date.now() + options.timeoutMs;
  let attempt = 0;
  while (true) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        const record: LockRecord = {
          pid: process.pid,
          token,
          createdAt: new Date().toISOString(),
        };
        await handle.writeFile(`${JSON.stringify(record)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      return token;
    } catch (cause) {
      if (!isErrnoCode(cause, 'EEXIST')) {
        throw new CapyAgentError(
          ERROR.STORE_ATOMIC_WRITE_FAILED,
          `cannot acquire data root lock: ${lockPath}`,
          { cause, detail: 'lock_failed' },
        );
      }
      if (await isStaleLock(lockPath, options.staleMs)) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new CapyAgentError(
          ERROR.STORE_ATOMIC_WRITE_FAILED,
          `timed out waiting for data root lock: ${lockPath}`,
          { detail: 'lock_timeout' },
        );
      }
      attempt += 1;
      await sleepMs(Math.min(250, 10 * 2 ** Math.min(attempt, 4)));
    }
  }
}

async function releaseFileLock(lockPath: string, token: string): Promise<void> {
  const record = await readLockRecord(lockPath);
  if (record !== undefined && record.token !== token) return;
  await unlink(lockPath).catch(() => undefined);
}

/**
 * Cross-process lock for read-modify-write transactions under one data root.
 * Same-process callers are serialized first (so a held lock never blocks the
 * event loop), then a lock file with owner PID/token guards other processes.
 * The lock is always released, including when `fn` throws.
 */
export async function withDataRootLock<T>(
  root: string,
  fn: () => Promise<T>,
  options: DataRootLockOptions = {},
): Promise<T> {
  const directory = path.resolve(root);
  await mkdir(directory, { recursive: true });
  const lockName = options.lockName ?? '.capyagent.lock';
  const lockPath = path.join(directory, lockName);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const staleMs = options.staleMs ?? 60_000;

  const previous = ROOT_LOCKS.get(lockPath) ?? Promise.resolve();
  const gate = Promise.withResolvers<void>();
  const tail = previous.then(() => gate.promise);
  ROOT_LOCKS.set(lockPath, tail);

  await previous;
  try {
    const token = await acquireFileLock(lockPath, { timeoutMs, staleMs });
    try {
      return await fn();
    } finally {
      await releaseFileLock(lockPath, token);
    }
  } finally {
    gate.resolve();
    if (ROOT_LOCKS.get(lockPath) === tail) ROOT_LOCKS.delete(lockPath);
  }
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Ids become path segments (`traces/<traceId>`, `checkpoints/<runId>.json`), so
 * they must not traverse or escape the data root. Trailing dots are rejected
 * because Windows strips them, which would alias two ids onto one file.
 */
export function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_SEGMENT.test(value) || value.endsWith('.')) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `${label} must be a single safe path segment, got ${JSON.stringify(value)}`,
    );
  }
}
