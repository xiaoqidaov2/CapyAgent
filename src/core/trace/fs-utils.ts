import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { ERROR, LingyiError } from '../../contracts/errors.js';

/** True when a filesystem error carries the given `code` (for example `ENOENT`). */
export function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

/**
 * TRD §9.3 commit protocol: write a sibling temp file, fsync it, then rename
 * over the target. A crash leaves either the old file or the new one, never a
 * partially written target. The temp name starts with the target basename so
 * leftover `.tmp-*` files are attributable and safe to sweep on startup.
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
    await rename(temp, target);
  } catch (cause) {
    await unlink(temp).catch(() => undefined);
    throw new LingyiError(ERROR.STORE_ATOMIC_WRITE_FAILED, `atomic write failed for ${target}`, {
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
    const handle = await open(filePath, 'a');
    try {
      await handle.write(line);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (cause) {
    throw new LingyiError(ERROR.STORE_ATOMIC_WRITE_FAILED, `append failed for ${filePath}`, {
      cause,
    });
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
    throw new LingyiError(
      ERROR.CONTRACT_PARAM_INVALID,
      `${label} must be a single safe path segment, got ${JSON.stringify(value)}`,
    );
  }
}
