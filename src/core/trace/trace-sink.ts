import { mkdir, readFile, truncate } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  type ModelCallRecord,
  modelCallRecordSchema,
  type TraceStep,
  traceStepSchema,
} from '../../contracts/trace.js';
import type { TraceSink } from '../loop/ports.js';
import { appendLineDurable, assertSafeSegment, isErrnoCode } from './fs-utils.js';
import { isRecord } from './json.js';

/**
 * Append-only Trace writer (TRD §3.6, §5.5). One JSONL file per trace at
 * `<dataRoot>/traces/<traceId>/trace.jsonl`; every line is an envelope:
 *
 *   { "schemaVersion": 2, "type": "step", "seq": 1, "step": { ...TraceStep } }
 *   { "schemaVersion": 2, "type": "modelCall", "seq": 1, "record": { ... } }
 *
 * Readers accept v1 lines (Trace v1 is read-only, TRD §3.15); writers emit v2.
 *
 * Steps own the `seq` sequence (contiguous from 1). A model-call line carries
 * the last committed step seq at write time, so a restart can read the tail and
 * continue without skipping or reusing a step number.
 */

const TRACE_FORMAT_VERSION = 2;

type StepLine = {
  schemaVersion: 1 | 2;
  type: 'step';
  seq: number;
  step: TraceStep;
};

type ModelCallLine = {
  schemaVersion: 1 | 2;
  type: 'modelCall';
  seq: number;
  record: ModelCallRecord;
};

type TraceLine = StepLine | ModelCallLine;

export class FileTraceSink implements TraceSink {
  readonly filePath: string;

  private lastSeq: number;
  private queue: Promise<void> = Promise.resolve();

  private constructor(filePath: string, lastSeq: number) {
    this.filePath = filePath;
    this.lastSeq = lastSeq;
  }

  /** Open (or create) a trace file and recover the last committed step seq. */
  static async open(filePath: string): Promise<FileTraceSink> {
    const absolute = path.resolve(filePath);
    try {
      await mkdir(path.dirname(absolute), { recursive: true });
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.STORE_ATOMIC_WRITE_FAILED,
        `cannot create trace directory for ${absolute}`,
        { cause },
      );
    }
    return new FileTraceSink(absolute, await lastCommittedSeq(absolute));
  }

  get seq(): number {
    return this.lastSeq;
  }

  appendStep(step: TraceStep): Promise<number> {
    return this.enqueue(async () => {
      const seq = this.lastSeq + 1;
      const parsed = traceStepSchema.safeParse({ ...step, seq });
      if (!parsed.success) {
        throw new CapyAgentError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          `trace step does not match the contract: ${parsed.error.issues
            .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
            .join('; ')}`,
        );
      }
      const line: StepLine = {
        schemaVersion: TRACE_FORMAT_VERSION,
        type: 'step',
        seq,
        step: parsed.data,
      };
      await appendLineDurable(this.filePath, `${JSON.stringify(line)}\n`);
      this.lastSeq = seq;
      return seq;
    });
  }

  appendModelCall(record: ModelCallRecord): Promise<void> {
    return this.enqueue(async () => {
      const parsed = modelCallRecordSchema.safeParse(record);
      if (!parsed.success) {
        throw new CapyAgentError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          `model call does not match the contract: ${parsed.error.issues
            .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
            .join('; ')}`,
        );
      }
      const line: ModelCallLine = {
        schemaVersion: TRACE_FORMAT_VERSION,
        type: 'modelCall',
        seq: this.lastSeq,
        record: parsed.data,
      };
      await appendLineDurable(this.filePath, `${JSON.stringify(line)}\n`);
    });
  }

  /**
   * Serialize appends so concurrent callers cannot allocate the same seq. A
   * failed append leaves the queue usable and `seq` unchanged.
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/** Build the TRD §9.1 path for a trace: `<dataRoot>/traces/<traceId>/trace.jsonl`. */
export function traceFilePath(dataRoot: string, traceId: string): string {
  assertSafeSegment(traceId, 'traceId');
  return path.join(path.resolve(dataRoot), 'traces', traceId, 'trace.jsonl');
}

/** Read every committed step, in seq order. A missing file is an empty trace. */
export async function readTrace(
  filePath: string,
  onModelCall?: (record: ModelCallRecord) => void,
): Promise<TraceStep[]> {
  const absolute = path.resolve(filePath);
  let text: string;
  try {
    text = await readFile(absolute, 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return [];
    throw error;
  }

  const steps: TraceStep[] = [];
  for (const line of committedLines(text)) {
    const parsed = parseTraceLine(line, absolute);
    if (parsed.type === 'modelCall') {
      if (parsed.seq > steps.length) {
        throw new CapyAgentError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          `trace ${absolute} has a model call at seq ${parsed.seq} before step ${steps.length + 1}`,
        );
      }
      onModelCall?.(parsed.record);
      continue;
    }
    const expected = steps.length + 1;
    if (parsed.step.seq !== expected) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `trace ${absolute} has a seq gap: expected ${expected}, got ${parsed.step.seq}`,
      );
    }
    steps.push(parsed.step);
  }
  return steps;
}

/**
 * Return the steps up to `seq` for a replay run. The trace file itself is never
 * rewritten: traces are append-only evidence (TRD §3.6).
 */
export async function replayTo(filePath: string, seq: number): Promise<TraceStep[]> {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `replay seq must be a non-negative integer, got ${String(seq)}`,
    );
  }
  const steps = await readTrace(filePath);
  if (seq > steps.length) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `cannot replay to seq ${seq}: ${path.resolve(filePath)} has ${steps.length} step(s)`,
    );
  }
  return steps.slice(0, seq);
}

/** Last committed step seq; a torn tail is truncated away first. */
async function lastCommittedSeq(filePath: string): Promise<number> {
  let buffer: Buffer;
  try {
    buffer = await readFile(filePath);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return 0;
    throw error;
  }
  if (buffer.length === 0) return 0;

  let end = buffer.length;
  if (buffer[end - 1] !== 0x0a) {
    const newline = buffer.lastIndexOf(0x0a, end - 1);
    end = newline + 1;
    await truncate(filePath, end);
  }
  if (end <= 1) return 0;

  const start = buffer.lastIndexOf(0x0a, end - 2) + 1;
  const line = buffer.subarray(start, end - 1).toString('utf8');
  if (line.trim().length === 0) return 0;
  return parseTraceLine(line, filePath).seq;
}

/**
 * Split off complete lines. The final segment is either the empty string after
 * a trailing newline or a torn append; neither is a committed step, so it is
 * dropped rather than parsed.
 */
function committedLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  lines.pop();
  return lines.filter((line) => line.length > 0);
}

function parseTraceLine(line: string, source: string): TraceLine {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (cause) {
    throw new CapyAgentError(
      ERROR.CONTRACT_VALIDATION_FAILED,
      `trace line in ${source} is not valid JSON`,
      { cause },
    );
  }
  if (!isRecord(raw) || (raw.schemaVersion !== 1 && raw.schemaVersion !== TRACE_FORMAT_VERSION)) {
    throw new CapyAgentError(
      ERROR.CONTRACT_VALIDATION_FAILED,
      `trace line in ${source} has an unsupported format version`,
    );
  }
  const lineVersion: 1 | 2 = raw.schemaVersion === 1 ? 1 : 2;

  if (raw.type === 'step') {
    const parsed = traceStepSchema.safeParse(raw.step);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `trace step in ${source} does not match the contract: ${parsed.error.issues
          .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    if (raw.seq !== parsed.data.seq) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `trace line in ${source} has seq ${String(raw.seq)} but its step has seq ${parsed.data.seq}`,
      );
    }
    return {
      schemaVersion: lineVersion,
      type: 'step',
      seq: parsed.data.seq,
      step: parsed.data,
    };
  }

  if (raw.type === 'modelCall') {
    if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `model call line in ${source} has an invalid seq`,
      );
    }
    const parsed = modelCallRecordSchema.safeParse(raw.record);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `model call in ${source} does not match the contract: ${parsed.error.issues
          .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    return {
      schemaVersion: lineVersion,
      type: 'modelCall',
      seq: raw.seq,
      record: parsed.data,
    };
  }

  throw new CapyAgentError(
    ERROR.CONTRACT_VALIDATION_FAILED,
    `trace line in ${source} has unknown type ${JSON.stringify(raw.type)}`,
  );
}
