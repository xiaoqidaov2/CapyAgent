import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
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
  if ((await realpath(target)) !== target) {
    throw new KnowledgeRefusal('证据文件路径不能经过符号链接。');
  }
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    // In particular, reject an ancestor replaced between realpath and open.
    // /proc/self/fd only exists on Linux; on Windows it resolves to a bogus
    // D:\proc\self\fd\<n> path and every read fails ENOENT. Windows has no
    // fd-path equivalent, so re-check the pathname and hand consume() the
    // verified target path instead (the open handle still pins the file and
    // the before/after stat comparison below still guards mutation).
    const fdPath = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : target;
    if ((await realpath(fdPath)) !== target) {
      throw new KnowledgeRefusal('证据文件路径已变更。');
    }
    const before = await handle.stat({ bigint: true });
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
