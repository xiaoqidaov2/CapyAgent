import { type BigIntStats, constants, realpathSync, statSync } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function invalidPath(message: string, cause?: unknown): CapyAgentError {
  return new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, message, { cause });
}

export function pathEscape(path: string): CapyAgentError {
  return new CapyAgentError(
    ERROR.DEVICE_PATH_ESCAPE,
    `路径超出授权根或经过不允许的符号链接：${path}`,
    {
      detail: 'out_of_root',
    },
  );
}

export function checkFileCancellation(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CapyAgentError(ERROR.DEVICE_CANCELLED, '文件操作已取消');
}

export function localFdPath(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

export function childCwd(handle: FileHandle): string {
  // Unlike /proc/self, this still names the held directory in the spawning
  // process when libuv performs chdir() in the child before exec().
  return `/proc/${process.pid}/fd/${handle.fd}`;
}

export async function openRegular(path: string, label: string): Promise<FileHandle> {
  const file = await open(path, FILE_FLAGS);
  try {
    if (!(await file.stat()).isFile()) throw invalidPath(`不是普通文件：${label}`);
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

export function sameInode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root === '/' ? root : `${root}/`);
}

type Root = { readonly path: string; readonly realPath: string; readonly identity: BigIntStats };

/** Canonical roots are pinned at composition time; symlink components are never
 * followed at the point of opening a directory or a final file. */
export class LinuxPathFence {
  private readonly workspace: string;
  private readonly roots: Root[] = [];

  constructor(workspaceRoot: string, allowedRoots: readonly string[]) {
    this.workspace = resolve(workspaceRoot);
    for (const entry of allowedRoots) {
      if (entry.trim() === '' || entry.includes('\0')) throw pathEscape(entry);
      const path = resolve(entry);
      try {
        const realPath = realpathSync.native(path);
        const identity = statSync(realPath, { bigint: true });
        if (!identity.isDirectory()) throw invalidPath(`授权根不是目录：${path}`);
        this.roots.push({ path, realPath, identity });
      } catch (error) {
        // A missing root cannot authorize a directory created after this snapshot.
        if (errno(error) !== 'ENOENT') throw error;
      }
    }
  }

  private input(label: string): string {
    if (label.trim() === '' || label.includes('\0')) throw pathEscape(label);
    const path = resolve(this.workspace, label);
    let match: { root: Root; prefix: string } | undefined;
    for (const root of this.roots) {
      for (const prefix of [root.path, root.realPath]) {
        if (inside(path, prefix) && (match === undefined || prefix.length > match.prefix.length)) {
          match = { root, prefix };
        }
      }
    }
    if (match === undefined) throw pathEscape(label);
    return resolve(match.root.realPath, relative(match.prefix, path));
  }

  private forPath(path: string, label: string): Root {
    let match: Root | undefined;
    for (const root of this.roots) {
      if (
        inside(path, root.realPath) &&
        (match === undefined || root.realPath.length > match.realPath.length)
      ) {
        match = root;
      }
    }
    if (match === undefined) throw pathEscape(label);
    return match;
  }

  private async translate<T>(label: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const code = errno(error);
      if (code === 'ELOOP') throw pathEscape(label);
      if (code === 'ENOENT' || code === 'ENOTDIR')
        throw invalidPath(`路径不存在或不是所需类型：${label}`, error);
      throw error;
    }
  }

  private async openDir(path: string, label: string): Promise<FileHandle> {
    try {
      return await open(path, DIRECTORY_FLAGS);
    } catch (error) {
      // Linux reports ENOTDIR for O_DIRECTORY | O_NOFOLLOW on a symlink.
      if (errno(error) === 'ENOTDIR' && (await lstatIfPresent(path))?.isSymbolicLink()) {
        throw pathEscape(label);
      }
      throw error;
    }
  }

  private async walk(
    root: Root,
    path: string,
    label: string,
    create = false,
    signal?: AbortSignal,
  ) {
    let dir = await this.openDir(root.realPath, label);
    let created = false;
    try {
      if (!sameInode(await dir.stat({ bigint: true }), root.identity)) throw pathEscape(label);
      const rel = relative(root.realPath, path);
      for (const name of rel === '' ? [] : rel.split('/')) {
        const at = join(localFdPath(dir), name);
        let next: FileHandle;
        try {
          next = await this.openDir(at, label);
        } catch (error) {
          if (!create || errno(error) !== 'ENOENT') throw error;
          checkFileCancellation(signal);
          try {
            await mkdir(at);
            created = true;
          } catch (mkdirError) {
            if (errno(mkdirError) !== 'EEXIST') throw mkdirError;
          }
          next = await this.openDir(at, label);
        }
        const parent = dir;
        dir = next;
        await parent.close();
      }
      return { dir, created };
    } catch (error) {
      await dir.close();
      throw error;
    }
  }

  async withEntry<T>(
    label: string,
    mode: 'read' | 'write',
    fn: (at: string, path: string) => Promise<T>,
  ): Promise<T> {
    return this.translate(label, async () => {
      const mapped = this.input(label);
      const path = mode === 'read' ? await realpath(mapped) : mapped;
      const root = this.forPath(path, label);
      const isRoot = path === root.realPath;
      if (isRoot && mode === 'write') throw pathEscape(label);
      const { dir } = await this.walk(root, isRoot ? path : dirname(path), label);
      try {
        // Keep the parent open across the operation, including the commit of an
        // atomic write. A concurrent pathname-to-symlink swap cannot redirect it.
        const at = `${localFdPath(dir)}/${isRoot ? '.' : basename(path)}`;
        return await fn(at, path);
      } finally {
        await dir.close();
      }
    });
  }

  async withDirectory<T>(label: string, fn: (dir: FileHandle) => Promise<T>): Promise<T> {
    return this.translate(label, async () => {
      const path = await realpath(this.input(label));
      const { dir } = await this.walk(this.forPath(path, label), path, label);
      try {
        return await fn(dir);
      } finally {
        await dir.close();
      }
    });
  }

  async makeDir(label: string, signal?: AbortSignal): Promise<boolean> {
    checkFileCancellation(signal);
    return this.translate(label, async () => {
      const path = this.input(label);
      const { dir, created } = await this.walk(
        this.forPath(path, label),
        path,
        label,
        true,
        signal,
      );
      await dir.close();
      return created;
    });
  }
}
