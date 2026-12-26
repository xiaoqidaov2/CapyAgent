import { createHash } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { type FrameRef, frameRefSchema } from '../../contracts/common.js';
import { type Frame, frameSchema } from '../../contracts/device.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { cachedFrameDigest } from '../../contracts/frame-hash.js';
import type { FrameStore } from '../loop/ports.js';
import { isErrnoCode, writeFileAtomic } from './fs-utils.js';

/**
 * Content-addressed frame store (TRD §9.1). Layout:
 *
 *   <root>/blobs/sha256/<first two hash chars>/<sha256>.png
 *
 * The same bytes are written once; a `FrameRef` only carries the hash, a
 * root-relative path and dimensions, never an absolute path.
 */
export class FileFrameStore implements FrameStore {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  async put(frame: Frame): Promise<FrameRef> {
    const parsed = frameSchema.safeParse(frame);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `frame does not match the contract: ${parsed.error.issues
          .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const value = parsed.data;
    const digest =
      cachedFrameDigest(value.data) ?? createHash('sha256').update(value.data).digest('hex');
    if (digest !== value.contentHash) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `frame content hashes to ${digest}, not the declared ${value.contentHash}`,
      );
    }

    const shard = digest.slice(0, 2);
    const relPath = `blobs/sha256/${shard}/${digest}.png`;
    const target = path.join(this.root, 'blobs', 'sha256', shard, `${digest}.png`);

    try {
      await mkdir(path.dirname(target), { recursive: true });
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.STORE_ATOMIC_WRITE_FAILED,
        `cannot create frame shard for ${digest}`,
        { cause },
      );
    }

    const existingSize = await fileSize(target);
    if (existingSize === null) {
      await writeFileAtomic(target, value.data);
    } else if (existingSize !== value.data.byteLength) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `stored frame ${digest} has ${existingSize} bytes, expected ${value.data.byteLength}`,
      );
    }

    return frameRefSchema.parse({
      sha256: digest,
      relPath,
      width: value.width,
      height: value.height,
      space: 'screenshot',
      kind: 'full',
      capturedAt: value.capturedAt,
    });
  }
}

async function fileSize(target: string): Promise<number | null> {
  try {
    return (await stat(target)).size;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  }
}
