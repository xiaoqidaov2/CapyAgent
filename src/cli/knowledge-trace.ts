import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { TraceStep } from '../contracts/trace.js';
import { readTrace, traceFilePath } from '../core/trace/trace-sink.js';

export class KnowledgeRefusal extends Error {}

export function isKnowledgeRead(kind: string): boolean {
  return kind === 'readFile' || kind === 'searchFiles' || kind === 'listDir';
}

export function committedKnowledgeRead(step: TraceStep): boolean {
  const { action, hostAction, toolResult } = step;
  return (
    step.status === 'success' &&
    isKnowledgeRead(action.kind) &&
    action.sideEffect === 'readOnly' &&
    hostAction?.kind === action.kind &&
    hostAction.sideEffect === 'readOnly' &&
    hostAction.path !== undefined &&
    hostAction.command === undefined &&
    hostAction.to === undefined &&
    toolResult?.ok === true &&
    toolResult.actionKind === action.kind
  );
}

export function knowledgeDigest(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function goalIdentity(goal: string): string {
  return knowledgeDigest(goal.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase());
}

/** Read a small regular file sealed to the given root, without following a substituted fd target. */
export async function readKnowledgeFile<T>(
  root: string,
  file: string,
  maxBytes: number,
  consume: (bytes: Buffer, fdPath: string) => T | Promise<T>,
): Promise<T> {
  const base = await realpath(root);
  const target = resolve(base, file);
  const name = relative(base, target);
  if (!name || name === '..' || name.startsWith(`..${sep}`) || isAbsolute(name)) {
    throw new KnowledgeRefusal('证据文件必须在指定目录内。');
  }
  // Windows paths are case-insensitive and realpath returns the on-disk
  // casing (and expands 8.3 short names), so compare folded there.
  const samePath = (left: string, right: string): boolean =>
    process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  if (!samePath(await realpath(target), target)) {
    throw new KnowledgeRefusal('证据文件路径不能经过符号链接。');
  }
  const handle = await open(
    target,
    // O_NOFOLLOW/O_NONBLOCK do not exist on Windows; the identity check
    // below is what seals the opened file there.
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    // In particular, reject an ancestor replaced between realpath and open.
    // Linux can name the opened file through /proc/self/fd; Windows has no
    // such path, so verify the handle and the path are the same file by
    // device + file index and hand consumers the sealed target path.
    const before = await handle.stat({ bigint: true });
    let fdPath = target;
    if (process.platform === 'linux') {
      fdPath = `/proc/self/fd/${handle.fd}`;
      if (!samePath(await realpath(fdPath), target)) {
        throw new KnowledgeRefusal('证据文件路径已变更。');
      }
    } else {
      const named = await stat(target, { bigint: true });
      if (named.dev !== before.dev || named.ino !== before.ino) {
        throw new KnowledgeRefusal('证据文件路径已变更。');
      }
    }
    if (!before.isFile() || before.size > maxBytes) {
      throw new KnowledgeRefusal(`证据必须是普通文件，且不超过 ${maxBytes} 字节。`);
    }
    const bytes = await readBounded(handle, Number(before.size));
    const value = await consume(bytes, fdPath);
    const after = await handle.stat({ bigint: true });
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw new KnowledgeRefusal('证据读取期间已变更，请重试。');
    }
    return value;
  } finally {
    await handle.close();
  }
}

async function readBounded(handle: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const result = await handle.read(bytes, offset, size - offset, offset);
    if (result.bytesRead === 0) throw new KnowledgeRefusal('证据读取期间被截断。');
    offset += result.bytesRead;
  }
  return bytes;
}

export async function readKnowledgeTrace(dataRoot: string, runId: string) {
  const tracePath = relative(resolve(dataRoot), traceFilePath(dataRoot, runId));
  return readKnowledgeFile(dataRoot, tracePath, 8 * 1024 * 1024, async (bytes, fdPath) => {
    if (bytes.length === 0 || bytes[bytes.length - 1] !== 0x0a) {
      throw new KnowledgeRefusal('轨迹缺失或尾部未提交。');
    }
    return { sha256: knowledgeDigest(bytes), steps: await readTrace(fdPath) };
  });
}
