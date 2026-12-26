import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { READ_FILE_MAX_BYTES, redactSensitiveText } from '../../contracts/host.js';
import type { ToolArtifactRef } from '../../contracts/model.js';
import { isInsideAllowedRoots } from '../loop/host-guard.js';
import type { ArtifactStore } from '../loop/ports.js';
import { assertSafeSegment, writeFileAtomic } from './fs-utils.js';

export const ARTIFACT_MAX_BYTES = READ_FILE_MAX_BYTES;
const TAIL_MARKER = '…[artifact truncated]…\n';

export type FileArtifactStoreOptions = {
  /**
   * The run's allowed roots — the same array the host policy fences with. Empty
   * or omitted: artifacts are human-readable only (`relPath`, no `readPath`).
   */
  readonly readableRoots?: readonly string[];
  /** Bounded stored content (default 1 MiB). */
  readonly maxBytes?: number;
  /** Credential-shaped redaction before writing; defaults to true. */
  readonly redact?: boolean;
};

export type ArtifactReadResult = {
  readonly content: string;
  readonly bytes: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly sha256: string;
};

function boundedRedacted(
  content: string,
  redact: boolean,
  maxBytes: number,
): {
  content: string;
  truncated: boolean;
} {
  const cleaned = redact ? redactSensitiveText(content) : content;
  const bytes = Buffer.byteLength(cleaned, 'utf8');
  if (bytes <= maxBytes) return { content: cleaned, truncated: false };
  const markerBytes = Buffer.byteLength(TAIL_MARKER, 'utf8');
  const room = Math.max(0, maxBytes - markerBytes);
  const raw = Buffer.from(cleaned, 'utf8');
  let start = raw.length - room;
  // Start on a UTF-8 code point boundary.
  while (start < raw.length && (raw[start]! & 0xc0) === 0x80) start += 1;
  return { content: `${TAIL_MARKER}${raw.subarray(start).toString('utf8')}`, truncated: true };
}

/**
 * Full tool output store (Issue #46, #79). Layout:
 *
 *   <dataRoot>/tool-results/<runId>/<stepId>/<name>
 *
 * The model only sees a bounded, tail-preserving excerpt; the trace and a human
 * reviewer can open the artifact by its data-root-relative path. Names are
 * constrained to single safe path segments so a tool never chooses the path.
 *
 * `readPath` is an absolute path the model can hand back to `readFile`. It is
 * omitted unless the artifact passes both fences `readFile` will apply: the
 * lexical allowed-root check on the declared root and containment of the
 * `realpath` in that root's `realpath` — never offer a path the executor rejects.
 */
export class FileArtifactStore implements ArtifactStore {
  readonly root: string;
  private readonly maxBytes: number;
  private readonly redact: boolean;
  private readonly readableRoots: readonly string[];

  constructor(root: string, options: FileArtifactStoreOptions = {}) {
    this.root = path.resolve(root);
    this.maxBytes = Math.min(
      Math.max(Math.trunc(options.maxBytes ?? ARTIFACT_MAX_BYTES), 1),
      ARTIFACT_MAX_BYTES,
    );
    this.redact = options.redact ?? true;
    this.readableRoots = (options.readableRoots ?? []).map((readable) => path.resolve(readable));
  }

  /**
   * Canonical form of a path that may not exist yet. Computed on use, never
   * cached at construction: the root often does not exist then, and on
   * Windows a declared path can carry an 8.3 short name (RUNNER~1) while
   * realpath returns the long form, so a cached declared-form root makes
   * every containment check against realpath targets fail as an escape.
   */
  private canonicalOf(target: string): string {
    try {
      return realpathSync.native(target);
    } catch {
      return target;
    }
  }

  async put(args: {
    runId: string;
    stepId: string;
    name: string;
    content: string;
  }): Promise<ToolArtifactRef> {
    assertSafeSegment(args.runId, 'runId');
    assertSafeSegment(args.stepId, 'stepId');
    assertSafeSegment(args.name, 'artifact name');
    const relPath = path.posix.join('tool-results', args.runId, args.stepId, args.name);
    const target = path.join(this.root, ...relPath.split('/'));
    const stored = boundedRedacted(args.content, this.redact, this.maxBytes);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await this.assertInsideStore(path.dirname(target));
    await writeFileAtomic(target, stored.content);
    const readPath = this.readablePathOf(target);
    return {
      relPath,
      ...(readPath === undefined ? {} : { readPath }),
      bytes: Buffer.byteLength(stored.content, 'utf8'),
      sha256: createHash('sha256').update(stored.content, 'utf8').digest('hex'),
    };
  }

  /** Bounded read-back by safe segments; the caller never supplies a path. */
  async read(args: {
    runId: string;
    stepId: string;
    name: string;
    maxBytes?: number;
  }): Promise<ArtifactReadResult> {
    assertSafeSegment(args.runId, 'runId');
    assertSafeSegment(args.stepId, 'stepId');
    assertSafeSegment(args.name, 'artifact name');
    const target = path.join(this.root, 'tool-results', args.runId, args.stepId, args.name);
    await this.assertInsideStore(target);
    let buffer: Buffer;
    try {
      buffer = await fsp.readFile(target);
    } catch (cause) {
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `artifact not found: ${args.name}`, {
        cause,
      });
    }
    const limit = Math.min(
      Math.max(Math.trunc(args.maxBytes ?? this.maxBytes), 1),
      ARTIFACT_MAX_BYTES,
    );
    const totalBytes = buffer.length;
    let contentBuffer = buffer;
    let truncated = false;
    if (buffer.length > limit) {
      let start = buffer.length - limit;
      while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
      contentBuffer = buffer.subarray(start);
      truncated = true;
    }
    const content = contentBuffer.toString('utf8');
    return {
      content,
      bytes: contentBuffer.length,
      totalBytes,
      truncated,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    };
  }

  /** Reject writes/reads through symlinks or junctions leaving the store root. */
  private async assertInsideStore(target: string): Promise<void> {
    let canonical: string;
    try {
      canonical = await fsp.realpath(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = await fsp.realpath(path.dirname(target)).catch(async () => {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        return fsp.realpath(path.dirname(target));
      });
      canonical = path.join(parent, path.basename(target));
    }
    const relative = path.relative(this.canonicalOf(this.root), canonical);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new CapyAgentError(ERROR.DEVICE_PATH_ESCAPE, 'artifact path escapes data root', {
        detail: 'out_of_root',
      });
    }
  }

  /** The absolute path to offer the model, or `undefined` when `readFile` would refuse it. */
  private readablePathOf(target: string): string | undefined {
    if (!this.canonicalRootIsReal(target)) return undefined;
    for (const declared of this.readableRoots) {
      // Executors resolve the target through realpath and check the root's realpath,
      // while the loop's guard checks the declared root lexically: satisfy both.
      // The declared form may use a Windows 8.3 short name while the real
      // target uses the long form; each side is checked in its own form.
      let real: string;
      try {
        real = realpathSync.native(target);
      } catch {
        continue;
      }
      const canonical = this.canonicalOf(declared);
      if (isInsideAllowedRoots(target, [declared]) && isInsideAllowedRoots(real, [canonical])) {
        return target;
      }
    }
    return undefined;
  }

  private canonicalRootIsReal(target: string): boolean {
    try {
      const real = realpathSync.native(target);
      const relative = path.relative(this.canonicalOf(this.root), real);
      return !(
        relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      );
    } catch {
      return false;
    }
  }
}
