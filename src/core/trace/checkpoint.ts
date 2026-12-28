import { createHash } from 'node:crypto';
import { readdir, readFile, truncate, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  contentHashSchema,
  evidenceRefSchema,
  sideEffectLevelSchema,
} from '../../contracts/common.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  type RunCheckpoint,
  type RunCheckpointContinuity,
  runCheckpointSchema,
} from '../../contracts/run.js';
import { assertionResultSchema } from '../../contracts/workflow.js';
import type { CheckpointStore } from '../loop/ports.js';
import {
  appendLineDurable,
  assertSafeSegment,
  isErrnoCode,
  mutate,
  writeFileAtomic,
} from './fs-utils.js';
import { readTrace } from './trace-sink.js';

/** TRD §9.3: keep the newest three checkpoints per run. */
const RETAINED_CHECKPOINTS = 3;

const CHECKPOINT_FILE = /^(\d+)\.json$/;

/* ------------------------------------------------- Trace integrity (T16) */

export type TraceTail = {
  /** Number of committed Trace steps in sequence. */
  readonly seq: number;
  /** Byte length of the committed prefix (complete lines only). */
  readonly bytes: number;
  /** Lowercase hex sha256 of the committed prefix. */
  readonly sha256: string;
  /** Bytes of a torn final append that were not committed. */
  readonly tornBytes: number;
};

/**
 * Read the committed Trace prefix without modifying it. A trailing partial
 * line is reported as `tornBytes`; `repairTraceTail` may then truncate it back
 * to the last committed newline before a resumed writer appends.
 */
export async function readTraceTail(tracePath: string): Promise<TraceTail> {
  let buffer: Buffer;
  try {
    buffer = await readFile(path.resolve(tracePath));
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) {
      return {
        seq: 0,
        bytes: 0,
        sha256: createHash('sha256').update('').digest('hex'),
        tornBytes: 0,
      };
    }
    throw error;
  }
  let end = buffer.length;
  if (end > 0 && buffer[end - 1] !== 0x0a) {
    const newline = buffer.lastIndexOf(0x0a, end - 1);
    end = newline + 1;
  }
  const committed = buffer.subarray(0, end);
  const steps = await readTrace(path.resolve(tracePath));
  return {
    seq: steps.length,
    bytes: committed.length,
    sha256: createHash('sha256').update(committed).digest('hex'),
    tornBytes: buffer.length - committed.length,
  };
}

/** Truncate an uncommitted torn tail; returns true when bytes were removed. */
export async function repairTraceTail(tracePath: string): Promise<boolean> {
  const tail = await readTraceTail(tracePath);
  if (tail.tornBytes === 0) return false;
  await truncate(path.resolve(tracePath), tail.bytes);
  return true;
}

/** Build continuity metadata from the currently committed Trace tail. */
export async function buildCheckpointContinuity(args: {
  readonly checkpoint: RunCheckpoint;
  readonly tracePath: string;
  readonly configRev: number;
  readonly assetVersions?: Readonly<Record<string, string>>;
  readonly journalSeq?: number;
}): Promise<RunCheckpointContinuity> {
  const tail = await readTraceTail(args.tracePath);
  return {
    traceSeq: tail.seq,
    traceBytes: tail.bytes,
    traceSha256: tail.sha256,
    configRev: args.configRev,
    assetVersions: { ...(args.assetVersions ?? {}) },
    confirmedLedgerHash: args.checkpoint.ledgerHash,
    ...(args.journalSeq === undefined ? {} : { journalSeq: args.journalSeq }),
  };
}

/* ------------------------------------------------- Action journal (T16) */

export const ACTION_JOURNAL_SCHEMA_VERSION = 1;
export const ACTION_DISPATCH_OUTCOMES = ['dispatching', 'not_sent', 'sent', 'unknown'] as const;
export type ActionDispatchOutcome = (typeof ACTION_DISPATCH_OUTCOMES)[number];

const actionIntentLineSchema = z.strictObject({
  schemaVersion: z.literal(1),
  type: z.literal('intent'),
  seq: z.number().int().positive(),
  runId: z.string().min(1),
  stepId: z.string().min(1),
  actionId: z.string().min(1),
  actionDigest: z.string().min(1),
  intent: z.string().min(1),
  sideEffect: sideEffectLevelSchema,
  recordedAt: z.iso.datetime(),
});

const actionDispatchLineSchema = z.strictObject({
  schemaVersion: z.literal(1),
  type: z.literal('dispatch'),
  seq: z.number().int().positive(),
  runId: z.string().min(1),
  actionId: z.string().min(1),
  outcome: z.enum(ACTION_DISPATCH_OUTCOMES),
  detail: z.string().min(1).optional(),
  recordedAt: z.iso.datetime(),
});

const actionVerificationLineSchema = z.strictObject({
  schemaVersion: z.literal(1),
  type: z.literal('verification'),
  seq: z.number().int().positive(),
  runId: z.string().min(1),
  actionId: z.string().min(1),
  passed: z.boolean(),
  assertions: z.array(assertionResultSchema),
  evidenceRefs: z.array(evidenceRefSchema).optional(),
  frameSha256: contentHashSchema.optional(),
  note: z.string().min(1).optional(),
  recordedAt: z.iso.datetime(),
});

const actionJournalLineSchema = z.discriminatedUnion('type', [
  actionIntentLineSchema,
  actionDispatchLineSchema,
  actionVerificationLineSchema,
]);
type ActionJournalLine = z.infer<typeof actionJournalLineSchema>;

export type ActionJournalIntentInput = {
  readonly runId: string;
  readonly stepId: string;
  readonly actionId: string;
  readonly actionDigest: string;
  readonly intent: string;
  readonly sideEffect: z.infer<typeof sideEffectLevelSchema>;
  readonly recordedAt: string;
};

export type ActionJournalVerificationInput = {
  readonly passed: boolean;
  readonly assertions: readonly z.infer<typeof assertionResultSchema>[];
  readonly evidenceRefs?: readonly z.infer<typeof evidenceRefSchema>[];
  readonly frameSha256?: string;
  readonly note?: string;
  readonly recordedAt: string;
};

export type ActionJournalEntry = {
  readonly runId: string;
  readonly stepId: string;
  readonly actionId: string;
  readonly actionDigest: string;
  readonly intent: string;
  readonly sideEffect: z.infer<typeof sideEffectLevelSchema>;
  readonly recordedAt: string;
  readonly status: 'intent' | ActionDispatchOutcome;
  readonly dispatchDetail?: string;
  readonly dispatchedAt?: string;
  readonly verification?: {
    readonly passed: boolean;
    readonly assertions: readonly z.infer<typeof assertionResultSchema>[];
    readonly evidenceRefs?: readonly z.infer<typeof evidenceRefSchema>[];
    readonly frameSha256?: string;
    readonly note?: string;
    readonly recordedAt: string;
  };
  readonly lastRecordedAt: string;
};

export type ActionJournalProtocol = {
  /** Largest folded journal seq; undefined when the journal is empty. */
  readonly seq: number | undefined;
  readonly entries: readonly ActionJournalEntry[];
};

/**
 * Per-run durable action journal (T16). One append-only, fsynced JSONL file
 * per run under `<root>/actions/<runId>.jsonl`:
 *
 *   intent       — persisted BEFORE dispatch: actionId, digest and intent.
 *   dispatching  — persisted immediately before the external call.
 *   outcome      — `not_sent | sent | unknown` after the call returns (or throws).
 *   verification — the fresh-frame assertion evidence.
 *
 * A crash between `intent` and `dispatching` provably did not send; a crash
 * after `dispatching` without an outcome is `unknown` and must block re-dispatch
 * until a human or a fact probe resolves it. Duplicate terminal records are
 * ignored: the first outcome/verification stays authoritative.
 */
export class FileActionJournal {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  filePath(runId: string): string {
    assertSafeSegment(runId, 'runId');
    return path.join(this.root, 'actions', `${runId}.jsonl`);
  }

  async recordIntent(input: ActionJournalIntentInput): Promise<ActionJournalEntry> {
    const parsedIntent = actionIntentLineSchema
      .omit({ seq: true, type: true, schemaVersion: true })
      .safeParse({
        runId: input.runId,
        stepId: input.stepId,
        actionId: input.actionId,
        actionDigest: input.actionDigest,
        intent: input.intent,
        sideEffect: input.sideEffect,
        recordedAt: input.recordedAt,
      });
    if (!parsedIntent.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `invalid action intent: ${parsedIntent.error.issues.map((issue) => issue.message).join('; ')}`,
      );
    }
    return mutate(this.filePath(input.runId), async () => {
      const current = await this.readProtocol(input.runId);
      const existing = current.entries.find((entry) => entry.actionId === input.actionId);
      if (existing !== undefined) {
        if (existing.actionDigest !== input.actionDigest) {
          throw new CapyAgentError(
            ERROR.STORE_CHECKSUM_MISMATCH,
            `action ${input.actionId} was already journaled with a different digest`,
          );
        }
        return existing;
      }
      const line: ActionJournalLine = {
        schemaVersion: ACTION_JOURNAL_SCHEMA_VERSION,
        type: 'intent',
        seq: (current.seq ?? 0) + 1,
        ...parsedIntent.data,
      };
      await this.appendLine(input.runId, line);
      return foldActionJournal([...current.lines, line]).entries.at(-1) as ActionJournalEntry;
    });
  }

  async recordDispatch(
    runId: string,
    actionId: string,
    outcome: ActionDispatchOutcome,
    args: { readonly recordedAt: string; readonly detail?: string },
  ): Promise<ActionJournalEntry> {
    const parsed = actionDispatchLineSchema
      .omit({ seq: true, type: true, schemaVersion: true })
      .safeParse({
        runId,
        actionId,
        outcome,
        ...(args.detail === undefined ? {} : { detail: args.detail }),
        recordedAt: args.recordedAt,
      });
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `invalid action dispatch record: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      );
    }
    return mutate(this.filePath(runId), async () => {
      const current = await this.readProtocol(runId);
      const existing = current.entries.find((entry) => entry.actionId === actionId);
      if (existing === undefined) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `action ${actionId} has no persisted intent to dispatch`,
        );
      }
      // The first terminal outcome is authoritative; retries are idempotent.
      if (
        existing.status === 'not_sent' ||
        existing.status === 'sent' ||
        existing.status === 'unknown'
      ) {
        return existing;
      }
      const line: ActionJournalLine = {
        schemaVersion: ACTION_JOURNAL_SCHEMA_VERSION,
        type: 'dispatch',
        seq: (current.seq ?? 0) + 1,
        ...parsed.data,
      };
      await this.appendLine(runId, line);
      return foldActionJournal([...current.lines, line]).entries.find(
        (entry) => entry.actionId === actionId,
      ) as ActionJournalEntry;
    });
  }

  async recordVerification(
    runId: string,
    actionId: string,
    verification: ActionJournalVerificationInput,
  ): Promise<ActionJournalEntry> {
    const parsed = actionVerificationLineSchema
      .omit({ seq: true, type: true, schemaVersion: true, runId: true, actionId: true })
      .safeParse({
        passed: verification.passed,
        assertions: [...verification.assertions],
        ...(verification.evidenceRefs === undefined
          ? {}
          : { evidenceRefs: [...verification.evidenceRefs] }),
        ...(verification.frameSha256 === undefined
          ? {}
          : { frameSha256: verification.frameSha256 }),
        ...(verification.note === undefined ? {} : { note: verification.note }),
        recordedAt: verification.recordedAt,
      });
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `invalid action verification: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      );
    }
    return mutate(this.filePath(runId), async () => {
      const current = await this.readProtocol(runId);
      const existing = current.entries.find((entry) => entry.actionId === actionId);
      if (existing === undefined) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `action ${actionId} has no persisted intent to verify`,
        );
      }
      if (existing.verification !== undefined) return existing;
      const line: ActionJournalLine = {
        schemaVersion: ACTION_JOURNAL_SCHEMA_VERSION,
        type: 'verification',
        seq: (current.seq ?? 0) + 1,
        runId,
        actionId,
        ...parsed.data,
      };
      await this.appendLine(runId, line);
      return foldActionJournal([...current.lines, line]).entries.find(
        (entry) => entry.actionId === actionId,
      ) as ActionJournalEntry;
    });
  }

  /** Folded entries in first-intent order. */
  async read(runId: string): Promise<ActionJournalEntry[]> {
    return (await this.readProtocol(runId)).entries;
  }

  async protocol(runId: string): Promise<ActionJournalProtocol> {
    const { seq, entries } = await this.readProtocol(runId);
    return { seq, entries };
  }

  private async readProtocol(runId: string): Promise<{
    seq: number | undefined;
    entries: ActionJournalEntry[];
    lines: ActionJournalLine[];
    tornTail: boolean;
  }> {
    const file = this.filePath(runId);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT'))
        return { seq: undefined, entries: [], lines: [], tornTail: false };
      throw error;
    }
    const tornTail = text.length > 0 && !text.endsWith('\n');
    const complete = tornTail ? text.slice(0, text.lastIndexOf('\n') + 1) : text;
    const lines: ActionJournalLine[] = [];
    let expected = 1;
    for (const rawLine of complete.split('\n')) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (cause) {
        throw new CapyAgentError(
          ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
          `action journal ${file} is not valid JSON`,
          { cause },
        );
      }
      const parsed = actionJournalLineSchema.safeParse(raw);
      if (!parsed.success) {
        throw new CapyAgentError(
          ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
          `action journal ${file} does not match the contract: ${parsed.error.issues
            .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
            .join('; ')}`,
        );
      }
      if (parsed.data.runId !== runId) {
        throw new CapyAgentError(
          ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
          `action journal ${file} belongs to run ${parsed.data.runId}`,
        );
      }
      if (parsed.data.seq !== expected) {
        throw new CapyAgentError(
          ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
          `action journal ${file} has seq ${parsed.data.seq}, expected ${expected}`,
        );
      }
      expected += 1;
      lines.push(parsed.data);
    }
    const folded = foldActionJournal(lines);
    return {
      seq: lines.at(-1)?.seq,
      entries: folded.entries,
      lines,
      tornTail,
    };
  }

  private async appendLine(runId: string, line: ActionJournalLine): Promise<void> {
    const file = this.filePath(runId);
    // Heal a torn tail in place so the next append starts on a clean line.
    try {
      const text = await readFile(file, 'utf8');
      if (text.length > 0 && !text.endsWith('\n')) {
        await truncate(file, text.lastIndexOf('\n') + 1);
      }
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
    }
    await appendLineDurable(file, `${JSON.stringify(line)}\n`);
  }
}

/**
 * Fold journal lines into one entry per action. Intents keep their first
 * record; the first terminal outcome and the first verification are
 * authoritative, so retried writes never create a second result.
 */
export function foldActionJournal(lines: readonly ActionJournalLine[]): {
  entries: ActionJournalEntry[];
  seq: number | undefined;
} {
  const byAction = new Map<string, ActionJournalEntry>();
  for (const line of lines) {
    if (line.type === 'intent') {
      const existing = byAction.get(line.actionId);
      if (existing !== undefined) continue;
      byAction.set(line.actionId, {
        runId: line.runId,
        stepId: line.stepId,
        actionId: line.actionId,
        actionDigest: line.actionDigest,
        intent: line.intent,
        sideEffect: line.sideEffect,
        recordedAt: line.recordedAt,
        status: 'intent',
        lastRecordedAt: line.recordedAt,
      });
      continue;
    }
    const existing = byAction.get(line.actionId);
    if (existing === undefined) {
      throw new CapyAgentError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `action journal record for ${line.actionId} has no preceding intent`,
      );
    }
    if (line.type === 'dispatch') {
      const terminalAlready =
        existing.status === 'not_sent' ||
        existing.status === 'sent' ||
        existing.status === 'unknown';
      if (line.outcome === 'dispatching' || !terminalAlready) {
        byAction.set(line.actionId, {
          ...existing,
          status: line.outcome,
          ...(line.detail === undefined ? {} : { dispatchDetail: line.detail }),
          dispatchedAt: line.recordedAt,
          lastRecordedAt: line.recordedAt,
        });
      }
      continue;
    }
    if (existing.verification === undefined) {
      byAction.set(line.actionId, {
        ...existing,
        verification: {
          passed: line.passed,
          assertions: line.assertions,
          ...(line.evidenceRefs === undefined ? {} : { evidenceRefs: line.evidenceRefs }),
          ...(line.frameSha256 === undefined ? {} : { frameSha256: line.frameSha256 }),
          ...(line.note === undefined ? {} : { note: line.note }),
          recordedAt: line.recordedAt,
        },
        lastRecordedAt: line.recordedAt,
      });
    }
  }
  return { entries: [...byAction.values()], seq: lines.at(-1)?.seq };
}

/**
 * Actions whose external effect cannot be proven either way. An intent-only
 * record (crash before `dispatching`) is provably not sent and does not block.
 * `dispatching`, `unknown`, and a `sent` action without verification do.
 */
export function pendingJournalActions(
  entries: readonly ActionJournalEntry[],
): ActionJournalEntry[] {
  return entries.filter(
    (entry) =>
      entry.status === 'dispatching' ||
      entry.status === 'unknown' ||
      (entry.status === 'sent' && entry.verification === undefined),
  );
}

/** Actions that crashed after persisting intent but before dispatch started. */
export function provablyNotSentActions(
  entries: readonly ActionJournalEntry[],
): ActionJournalEntry[] {
  return entries.filter((entry) => entry.status === 'intent');
}

/**
 * Atomic checkpoint store (TRD §4.6, §9.1, §9.3).
 *
 * Layout: `<root>/checkpoints/<runId>/<seq>.json`, one immutable file per commit,
 * written as `<seq>.json.tmp-<uuid>` and renamed into place. A reader therefore
 * always sees a complete document, a crash never damages the previous one, and
 * the newest three are kept for diagnosis.
 */
export class FileCheckpointStore implements CheckpointStore {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  async write(checkpoint: RunCheckpoint): Promise<void> {
    const parsed = runCheckpointSchema.safeParse(checkpoint);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `checkpoint does not match the contract: ${parsed.error.issues
          .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const value = parsed.data;
    const directory = this.directoryFor(value.runId);
    await writeFileAtomic(path.join(directory, `${value.seq}.json`), `${JSON.stringify(value)}\n`);
    await this.prune(directory);
  }

  /** Newest checkpoint for the run; `null` only when the run has none. */
  async read(runId: string): Promise<RunCheckpoint | null> {
    const directory = this.directoryFor(runId);
    const seqs = await this.listSeqs(directory);
    const newest = seqs.at(-1);
    if (newest === undefined) return null;

    const target = path.join(directory, `${newest}.json`);
    let text: string;
    try {
      text = await readFile(target, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return null;
      throw error;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `checkpoint ${runId}@${newest} is not valid JSON`,
        { cause },
      );
    }

    const parsed = runCheckpointSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `checkpoint ${runId}@${newest} does not match the contract: ${parsed.error.issues
          .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    if (parsed.data.runId !== runId) {
      throw new CapyAgentError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `checkpoint file ${target} belongs to run ${parsed.data.runId}`,
      );
    }
    return parsed.data;
  }

  private directoryFor(runId: string): string {
    assertSafeSegment(runId, 'runId');
    return path.join(this.root, 'checkpoints', runId);
  }

  /** Committed seq numbers, ascending. Missing directory means no checkpoints. */
  private async listSeqs(directory: string): Promise<number[]> {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw error;
    }
    const seqs: number[] = [];
    for (const entry of entries) {
      const match = CHECKPOINT_FILE.exec(entry);
      if (match?.[1] !== undefined) seqs.push(Number(match[1]));
    }
    return seqs.sort((left, right) => left - right);
  }

  /**
   * Best effort: the checkpoint is already committed, so housekeeping failure
   * must not report the write as failed. Leftovers are swept on the next write.
   */
  private async prune(directory: string): Promise<void> {
    const seqs = await this.listSeqs(directory);
    const excess = seqs.slice(0, Math.max(0, seqs.length - RETAINED_CHECKPOINTS));
    for (const seq of excess) {
      await unlink(path.join(directory, `${seq}.json`)).catch(() => undefined);
    }
  }
}
