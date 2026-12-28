import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  type FileHandle,
  link,
  open,
  opendir,
  readdir,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, matchesGlob } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  type DirEntry,
  type HostPort,
  LIST_DIR_MAX_ENTRIES,
  PATCH_MAX_BYTES,
  READ_FILE_DEFAULT_BYTES,
  READ_FILE_MAX_BYTES,
  SEARCH_DEFAULT_MAX_RESULTS,
  SEARCH_MATCH_MAX_CHARS,
  SEARCH_MAX_FILE_BYTES,
  SEARCH_MAX_FILES_SCANNED,
  SEARCH_MAX_RESULTS,
  SEARCH_PATTERN_MAX_CHARS,
  type SearchMatch,
} from '../../contracts/host.js';
import {
  checkFileCancellation,
  errno,
  invalidPath,
  type LinuxPathFence,
  localFdPath,
  lstatIfPresent,
  openRegular,
  pathEscape,
} from './host-paths.js';
import { clampPositive } from './host-process.js';

const IO_CHUNK_BYTES = 64 * 1024;
const SEARCH_MAX_ENTRIES = 4 * SEARCH_MAX_FILES_SCANNED;
const SEARCH_BYTE_BUDGET = 64 * SEARCH_MAX_FILE_BYTES;
const REGEXP_TIMEOUT_MS = 2000;
const TEXT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// electron-vite relocates this module under dist/src/main or main/chunks.
// The CLI packager discovers the unbundled worker through its literal URL.
const moduleDir = basename(import.meta.dirname);
const searchWorkerUrl =
  moduleDir === 'main' || moduleDir === 'chunks'
    ? new URL(
        `${moduleDir === 'chunks' ? '../..' : '..'}/device/linux/host-search-worker.js`,
        import.meta.url,
      )
    : new URL('./host-search-worker.js', import.meta.url);

type FilePort = Pick<
  HostPort,
  | 'statPath'
  | 'readFile'
  | 'writeFile'
  | 'applyPatch'
  | 'deletePath'
  | 'movePath'
  | 'makeDir'
  | 'listDir'
  | 'searchFiles'
>;

function patchFailed(
  detail: 'patch_ambiguous' | 'patch_not_found' | 'patch_too_large',
  message: string,
) {
  return new CapyAgentError(ERROR.DEVICE_PATCH_FAILED, message, { detail });
}

function searchError(message: string, cause?: unknown) {
  return new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, message, {
    detail: 'search_pattern',
    cause,
  });
}

async function withFile<T>(
  at: string,
  label: string,
  fn: (file: FileHandle, stats: Stats) => Promise<T>,
): Promise<T> {
  const file = await openRegular(at, label);
  try {
    return await fn(file, await file.stat());
  } finally {
    await file.close();
  }
}

async function readAtMost(file: FileHandle, limit: number, position = 0): Promise<Buffer> {
  const data = Buffer.allocUnsafe(limit);
  let length = 0;
  while (length < limit) {
    const { bytesRead } = await file.read(data, length, limit - length, position + length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return data.subarray(0, length);
}

function utf8End(data: Buffer): number {
  // A byte-limited text preview should not emit a replacement character for
  // an otherwise valid character that straddles the limit.
  let i = data.length - 1;
  while (i >= 0 && (data.readUInt8(i) & 0xc0) === 0x80) i -= 1;
  if (i < 0) return data.length;
  const first = data.readUInt8(i);
  const width =
    first >= 0xf0 && first <= 0xf4
      ? 4
      : first >= 0xe0 && first <= 0xef
        ? 3
        : first >= 0xc2 && first <= 0xdf
          ? 2
          : 1;
  return i + width > data.length ? i : data.length;
}

async function fileWindow(
  file: FileHandle,
  stats: Stats,
  args: Parameters<HostPort['readFile']>[0],
) {
  const maxBytes = clampPositive(args.maxBytes, READ_FILE_MAX_BYTES, READ_FILE_DEFAULT_BYTES);
  const offset = args.offset ?? 0;
  const end = args.limit === undefined ? Infinity : offset + args.limit;
  const lineMode = args.offset !== undefined || args.limit !== undefined;
  const block = Buffer.allocUnsafe(Math.min(stats.size, IO_CHUNK_BYTES));
  let startAt = offset === 0 ? 0 : undefined;
  let endAt: number | undefined;
  let newlines = 0;
  let position = 0;
  let cachedAt = 0;
  let cachedLength = 0;
  let last: number | undefined;
  // Count actual lines and locate the requested window without allocating the
  // file or mistaking the first maxBytes bytes for the whole file.
  while (position < stats.size) {
    const { bytesRead } = await file.read(
      block,
      0,
      Math.min(stats.size - position, block.length),
      position,
    );
    if (bytesRead === 0) break;
    cachedAt = position;
    cachedLength = bytesRead;
    last = block[bytesRead - 1];
    const chunk = block.subarray(0, bytesRead);
    for (let index = chunk.indexOf(10); index !== -1; index = chunk.indexOf(10, index + 1)) {
      newlines += 1;
      if (newlines === offset) startAt = position + index + 1;
      if (newlines === end) endAt = position + index;
    }
    position += bytesRead;
  }
  const totalLines = newlines + (position !== 0 && last !== 10 ? 1 : 0);
  const start = startAt ?? position;
  const stop = lineMode ? (endAt ?? (last === 10 ? position - 1 : position)) : position;
  const span = Math.max(0, stop - start);
  const length = Math.min(span, maxBytes);
  const data =
    start >= cachedAt && start + length <= cachedAt + cachedLength
      ? block.subarray(start - cachedAt, start - cachedAt + length)
      : await readAtMost(file, length, start);
  const bytes = length < span ? utf8End(data) : data.length;
  const content = data.toString('utf8', 0, bytes);
  let returnedLines = Math.max(0, Math.min(end, totalLines) - offset);
  if (bytes < span) {
    returnedLines = bytes > 0 && data[bytes - 1] !== 10 ? 1 : 0;
    for (
      let index = data.indexOf(10);
      index !== -1 && index < bytes;
      index = data.indexOf(10, index + 1)
    )
      returnedLines += 1;
  }
  return {
    content,
    bytes,
    truncated: offset > 0 || end < totalLines || bytes < span || position < stats.size,
    totalLines,
    startLine: offset + 1,
    endLine: offset + returnedLines,
  };
}

function assertWritable(stats: Stats | undefined, label: string): void {
  if (stats?.isSymbolicLink()) throw pathEscape(label);
  if (stats !== undefined && !stats.isFile()) throw invalidPath(`不是普通文件：${label}`);
}

function unchanged(before: Stats, after: Stats | undefined): boolean {
  return (
    after !== undefined &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

async function atomicWrite(
  at: string,
  label: string,
  content: string,
  encoding: BufferEncoding,
  before: Stats | undefined,
  signal: AbortSignal | undefined,
): Promise<Stats> {
  checkFileCancellation(signal);
  const temp = join(dirname(at), `.capy-${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', before === undefined ? 0o666 : before.mode & 0o777);
  let renamed = false;
  try {
    checkFileCancellation(signal);
    await handle.writeFile(content, { encoding });
    if (before !== undefined) await handle.chmod(before.mode & 0o777);
    if (before === undefined) {
      checkFileCancellation(signal);
      try {
        // Link the prepared file into place without overwriting a new entry.
        await link(temp, at);
      } catch (error) {
        if (errno(error) === 'EEXIST') throw invalidPath(`目标已出现，未写入：${label}`, error);
        throw error;
      }
    } else {
      if (!unchanged(before, await lstatIfPresent(at)))
        throw invalidPath(`文件已变更，未写入：${label}`);
      checkFileCancellation(signal);
      await rename(temp, at);
      renamed = true;
    }
    return await handle.stat();
  } finally {
    try {
      await handle.close();
    } finally {
      if (!renamed) await unlink(temp);
    }
  }
}

async function readSearchText(at: string, label: string, remaining: number) {
  try {
    return await withFile(at, label, async (file, stats) => {
      if (stats.size > SEARCH_MAX_FILE_BYTES) return undefined;
      if (stats.size > remaining) return null;
      const data = await readAtMost(file, stats.size + 1);
      if (data.length > remaining) return null;
      let text: string | undefined;
      if (data.length <= stats.size && !data.includes(0)) {
        try {
          text = TEXT.decode(data);
        } catch {
          // Invalid UTF-8 is skipped but still counts toward the read budget.
        }
      }
      return { text, bytes: data.length };
    });
  } catch (error) {
    const code = errno(error);
    if (
      code === 'ENOENT' ||
      code === 'ELOOP' ||
      code === 'EACCES' ||
      code === 'EPERM' ||
      code === ERROR.CONTRACT_PARAM_INVALID
    )
      return undefined;
    throw error;
  }
}

async function matchText(
  worker: Worker,
  path: string,
  text: string,
  maxResults: number,
): Promise<SearchMatch[]> {
  const done = Promise.withResolvers<{ line: number; text: string }[]>();
  const onExit = (code: number) => done.reject(searchError(`搜索进程未完成（退出码 ${code}）`));
  worker.once('message', done.resolve);
  worker.once('error', done.reject);
  worker.once('exit', onExit);
  const timeout = setTimeout(
    () => done.reject(searchError('正则表达式匹配超时；请缩小模式范围')),
    REGEXP_TIMEOUT_MS,
  );
  try {
    worker.postMessage({ text, maxResults });
    return (await done.promise).map((hit) => ({ path, ...hit }));
  } finally {
    clearTimeout(timeout);
    worker.off('message', done.resolve);
    worker.off('error', done.reject);
    worker.off('exit', onExit);
  }
}

async function searchFiles(fence: LinuxPathFence, args: Parameters<HostPort['searchFiles']>[0]) {
  const maxResults = clampPositive(args.maxResults, SEARCH_MAX_RESULTS, SEARCH_DEFAULT_MAX_RESULTS);
  if (args.glob !== undefined && args.glob.length > SEARCH_PATTERN_MAX_CHARS)
    throw searchError('文件名匹配模式过长');
  if (args.pattern !== undefined) {
    if (args.pattern.length > SEARCH_PATTERN_MAX_CHARS) throw searchError('正则表达式过长');
    try {
      // Validate before doing any filesystem work. Matching runs off the main
      // thread because validation alone cannot bound JS regex backtracking.
      new RegExp(args.pattern);
    } catch (error) {
      throw searchError('搜索正则表达式无效', error);
    }
  }
  const matches: SearchMatch[] = [];
  const pending = [''];
  let worker: Worker | undefined;
  let filesScanned = 0;
  let filesSkipped = 0;
  let bytesLeft = SEARCH_BYTE_BUDGET;
  let entriesLeft = SEARCH_MAX_ENTRIES;
  let truncated = false;
  try {
    while (!truncated && pending.length > 0) {
      const relative = pending.pop() as string;
      const label = join(args.path, relative);
      try {
        await fence.withDirectory(label, async (dir) => {
          for await (const entry of await opendir(localFdPath(dir))) {
            if (entriesLeft === 0) {
              truncated = true;
              break;
            }
            entriesLeft -= 1;
            const path = join(relative, entry.name);
            if (
              entry.isSymbolicLink() ||
              (entry.isDirectory() && (entry.name === '.git' || entry.name === 'node_modules'))
            ) {
              filesSkipped += 1;
            } else if (entry.isDirectory()) {
              pending.push(path);
            } else if (entry.isFile()) {
              if (filesScanned === SEARCH_MAX_FILES_SCANNED) {
                truncated = true;
                break;
              }
              filesScanned += 1;
              if (args.glob !== undefined && !matchesGlob(path, args.glob)) continue;
              if (args.pattern === undefined) {
                matches.push({ path, line: 1, text: '' });
              } else {
                const input = await readSearchText(
                  join(localFdPath(dir), entry.name),
                  path,
                  bytesLeft,
                );
                if (input === null) {
                  truncated = true;
                  break;
                }
                bytesLeft -= input?.bytes ?? 0;
                if (input?.text === undefined) {
                  filesSkipped += 1;
                  continue;
                }
                worker ??= new Worker(searchWorkerUrl, {
                  workerData: { pattern: args.pattern, maxChars: SEARCH_MATCH_MAX_CHARS },
                  execArgv: [],
                  env: {},
                });
                const hits = await matchText(worker, path, input.text, maxResults - matches.length);
                matches.push(...hits);
              }
              if (matches.length === maxResults) {
                truncated = true;
                break;
              }
            }
          }
        });
      } catch (error) {
        const code = errno(error);
        if (
          relative === '' ||
          ![ERROR.DEVICE_PATH_ESCAPE, ERROR.CONTRACT_PARAM_INVALID, 'EACCES', 'EPERM'].some(
            (entry) => entry === code,
          ) ||
          (error instanceof CapyAgentError && error.detail === 'search_pattern')
        )
          throw error;
        filesSkipped += 1;
      }
    }
  } finally {
    await worker?.terminate();
  }
  return { matches, truncated, filesScanned, filesSkipped };
}

export function createLinuxFilePort(fence: LinuxPathFence): FilePort {
  return {
    statPath: ({ path }) =>
      fence.withEntry(path, 'read', async (at, real) => {
        const stats = await lstatIfPresent(at);
        if (stats === undefined) throw invalidPath(`路径不存在：${path}`);
        if (stats.isSymbolicLink()) throw pathEscape(path);
        return {
          path: real,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          isFile: stats.isFile(),
          isDirectory: stats.isDirectory(),
        };
      }),
    readFile: (args) =>
      fence.withEntry(args.path, 'read', (at, realPath) =>
        withFile(at, args.path, async (file, stats) => ({
          ...(await fileWindow(file, stats, args)),
          realPath,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
        })),
      ),
    writeFile: ({ path, content, encoding = 'utf8', signal }) =>
      fence.withEntry(path, 'write', async (at) => {
        const before = await lstatIfPresent(at);
        assertWritable(before, path);
        await atomicWrite(at, path, content, encoding, before, signal);
      }),
    applyPatch: (args) =>
      fence.withEntry(args.path, 'write', (at) =>
        withFile(at, args.path, async (file, before) => {
          const { path, oldText, newText, replaceAll, signal } = args;
          checkFileCancellation(signal);
          if (oldText === '' || !oldText.isWellFormed() || !newText.isWellFormed())
            throw invalidPath('补丁需要非空查找文本和有效的 Unicode 文本');
          if (before.size > PATCH_MAX_BYTES)
            throw patchFailed('patch_too_large', `文件超过补丁大小上限：${path}`);
          const original = await readAtMost(file, before.size + 1);
          if (original.length !== before.size) throw invalidPath(`文件已变更，未应用补丁：${path}`);
          if (original.includes(0)) throw invalidPath(`不能为二进制文件应用文本补丁：${path}`);
          let text: string;
          try {
            text = TEXT.decode(original);
          } catch (error) {
            throw invalidPath(`补丁文件不是 UTF-8：${path}`, error);
          }
          const first = text.indexOf(oldText);
          if (first === -1) throw patchFailed('patch_not_found', `未找到要替换的文本：${path}`);
          let replacements = 1;
          if (replaceAll === true) {
            for (
              let at = text.indexOf(oldText, first + oldText.length);
              at !== -1;
              at = text.indexOf(oldText, at + oldText.length)
            )
              replacements += 1;
          } else if (text.indexOf(oldText, first + 1) !== -1) {
            throw patchFailed(
              'patch_ambiguous',
              `有多个匹配位置；请提供更精确的上下文或指定全部替换：${path}`,
            );
          }
          const bytes =
            original.length +
            replacements * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
          if (bytes > PATCH_MAX_BYTES)
            throw patchFailed('patch_too_large', `补丁结果超过大小上限：${path}`);
          const next =
            replaceAll === true
              ? text.replaceAll(oldText, () => newText)
              : `${text.slice(0, first)}${newText}${text.slice(first + oldText.length)}`;
          const updated = await atomicWrite(at, path, next, 'utf8', before, signal);
          return { path, replacements, bytes: updated.size, mtimeMs: updated.mtimeMs };
        }),
      ),
    deletePath: ({ path, signal }) =>
      fence.withEntry(path, 'write', async (at) => {
        const stats = await lstatIfPresent(at);
        if (stats === undefined) throw invalidPath(`路径不存在：${path}`);
        checkFileCancellation(signal);
        if (stats.isDirectory()) {
          try {
            await rmdir(at);
          } catch (error) {
            if (errno(error) === 'ENOTEMPTY' || errno(error) === 'EEXIST')
              throw invalidPath(`目录非空；不递归删除：${path}`, error);
            throw error;
          }
          return { path, kind: 'directory' };
        }
        await unlink(at);
        return { path, kind: stats.isSymbolicLink() ? 'link' : 'file' };
      }),
    movePath: ({ from, to, signal }) =>
      fence.withEntry(from, 'write', (source, sourcePath) =>
        fence.withEntry(to, 'write', async (target, targetPath) => {
          const origin = await lstatIfPresent(source);
          if (origin === undefined) throw invalidPath(`源路径不存在：${from}`);
          if (origin.isSymbolicLink()) throw pathEscape(from);
          if (sourcePath !== targetPath) {
            const destination = await lstatIfPresent(target);
            if (destination?.isSymbolicLink()) throw pathEscape(to);
            if (destination !== undefined) throw invalidPath(`目标已经存在：${to}`);
            checkFileCancellation(signal);
            await rename(source, target);
          }
          return { from, to };
        }),
      ),
    makeDir: async ({ path, signal }) => ({ path, created: await fence.makeDir(path, signal) }),
    listDir: ({ path, maxEntries }) =>
      fence.withDirectory(path, async (dir) => {
        const limit = clampPositive(maxEntries, LIST_DIR_MAX_ENTRIES);
        const root = localFdPath(dir);
        const known = await readdir(root, { withFileTypes: true });
        known.sort((left, right) => left.name.localeCompare(right.name));
        const entries: DirEntry[] = [];
        for (const entry of known) {
          if (entries.length === limit) break;
          const info = await lstatIfPresent(join(root, entry.name));
          if (info === undefined) continue;
          entries.push({
            name: entry.name,
            kind: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
            bytes: info.isFile() ? info.size : 0,
            modifiedAt: info.mtime.toISOString(),
          });
        }
        return { entries, truncated: known.length > limit };
      }),
    searchFiles: (args) => searchFiles(fence, args),
  };
}
