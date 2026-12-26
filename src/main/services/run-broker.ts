import type { RunEventBatch, SequencedRunEvent } from '../../contracts/ipc.js';
import { type RunEvent, type RunState, runEventSchema } from '../../contracts/run.js';

/**
 * 运行事件合批与重放（TRD §7.2 节流与背压）。
 *
 * 主进程是唯一分配 `seq` 的地方：事件一到就编号并进入环形缓存，再按「80ms 或
 * 累计 16 条，先到者」合批推给渲染进程。未订阅期间的事件不丢，`subscribe` 按
 * `fromSeq` 重放；`snapshot` 用环形缓存重建最近状态。
 *
 * 校验在入口：每个事件先过 `runEventSchema`，不合规的事件只记日志、不编号也不发送，
 * 避免把一条坏事件变成渲染进程的永久缺口。
 */

export type RunBrokerOptions = {
  sink: { runEvent(batch: RunEventBatch): void };
  now: () => number;
  batchMs?: number;
  maxBatch?: number;
  recentLimit?: number;
  log?: (message: string) => void;
};

export type RunBrokerSnapshot = {
  readonly runId: string;
  readonly lastSeq: number;
  readonly lastState: RunState | undefined;
  readonly lastEvent: RunEvent | undefined;
  readonly recent: readonly SequencedRunEvent[];
  /** Oldest seq still available in the in-memory window (undefined when empty). */
  readonly oldestSeq: number | undefined;
};

export type IngestResult =
  | { readonly status: 'applied'; readonly seq: number }
  | { readonly status: 'duplicate'; readonly seq: number }
  | { readonly status: 'gap'; readonly seq: number; readonly missingFrom: number }
  | { readonly status: 'unknown-run' }
  | { readonly status: 'invalid' };

type Stream = {
  readonly runId: string;
  seq: number;
  readonly recent: SequencedRunEvent[];
  readonly pending: SequencedRunEvent[];
  timer: ReturnType<typeof setTimeout> | undefined;
  subscribed: boolean;
  deliveredUpTo: number;
  lastState: RunState | undefined;
  lastEvent: RunEvent | undefined;
};

const DEFAULT_BATCH_MS = 80;
const DEFAULT_MAX_BATCH = 16;
const DEFAULT_RECENT_LIMIT = 200;

export class RunEventBroker {
  private readonly sink: RunBrokerOptions['sink'];
  private readonly now: () => number;
  private readonly batchMs: number;
  private readonly maxBatch: number;
  private readonly recentLimit: number;
  private readonly log: (message: string) => void;
  private readonly streams = new Map<string, Stream>();

  constructor(options: RunBrokerOptions) {
    this.sink = options.sink;
    this.now = options.now;
    this.batchMs = options.batchMs ?? DEFAULT_BATCH_MS;
    this.maxBatch = options.maxBatch ?? DEFAULT_MAX_BATCH;
    this.recentLimit = options.recentLimit ?? DEFAULT_RECENT_LIMIT;
    this.log = options.log ?? ((message: string) => console.error(message));
  }

  createRun(runId: string): void {
    if (this.streams.has(runId)) return;
    this.streams.set(runId, {
      runId,
      seq: 0,
      recent: [],
      pending: [],
      timer: undefined,
      subscribed: false,
      deliveredUpTo: 0,
      lastState: undefined,
      lastEvent: undefined,
    });
  }

  hasRun(runId: string): boolean {
    return this.streams.has(runId);
  }

  /** 编号并入队一条事件；契约不合规或未知运行时返回 false。 */
  emit(event: RunEvent): boolean {
    const parsed = runEventSchema.safeParse(event);
    if (!parsed.success) {
      this.log(
        `[run-broker] dropped an invalid run event: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
      return false;
    }
    const value = parsed.data;
    const stream = this.streams.get(value.runId);
    if (stream === undefined) {
      this.log(`[run-broker] dropped an event for an unknown run: ${value.runId}`);
      return false;
    }

    stream.seq += 1;
    const entry: SequencedRunEvent = { seq: stream.seq, event: value };
    stream.recent.push(entry);
    if (stream.recent.length > this.recentLimit) {
      stream.recent.splice(0, stream.recent.length - this.recentLimit);
    }
    stream.lastState = value.state;
    stream.lastEvent = value;
    if (stream.subscribed) {
      stream.pending.push(entry);
      if (stream.pending.length >= this.maxBatch) this.flush(stream);
      else this.schedule(stream);
    }
    return true;
  }

  /** 订阅后续事件并从 `fromSeq` 之后重放；返回当前 `lastSeq`。 */
  subscribe(runId: string, fromSeq: number): { lastSeq: number } {
    const stream = this.mustGet(runId);
    stream.subscribed = true;
    stream.deliveredUpTo = Math.max(stream.deliveredUpTo, fromSeq);
    if (stream.pending.length === 0) {
      const replay = stream.recent.filter((entry) => entry.seq > fromSeq);
      if (replay.length > 0) this.sendInBatches(stream, replay);
    }
    return { lastSeq: stream.seq };
  }

  unsubscribe(runId: string): void {
    const stream = this.streams.get(runId);
    if (stream === undefined) return;
    this.flush(stream);
    stream.subscribed = false;
  }

  lastSeq(runId: string): number {
    return this.mustGet(runId).seq;
  }

  lastState(runId: string): RunState | undefined {
    return this.mustGet(runId).lastState;
  }

  lastEvent(runId: string): RunEvent | undefined {
    return this.mustGet(runId).lastEvent;
  }

  recent(runId: string): SequencedRunEvent[] {
    return [...this.mustGet(runId).recent];
  }

  /** Snapshot used to fill a missing sequence range without inventing events. */
  snapshot(runId: string): RunBrokerSnapshot {
    const stream = this.mustGet(runId);
    return {
      runId,
      lastSeq: stream.seq,
      lastState: stream.lastState,
      lastEvent: stream.lastEvent,
      recent: [...stream.recent],
      oldestSeq: stream.recent[0]?.seq,
    };
  }

  /** True when `fromSeq` is older than the retained window and needs a snapshot. */
  needsSnapshot(runId: string, fromSeq: number): boolean {
    const stream = this.mustGet(runId);
    const oldest = stream.recent[0]?.seq;
    if (oldest === undefined) return stream.seq > fromSeq;
    return fromSeq < oldest - 1;
  }

  /**
   * Ingest an already-sequenced event idempotently by `runId + seq`:
   * duplicates are ignored, a gap is reported with the snapshot needed to fill
   * it, and only the immediate next seq mutates the stream.
   */
  ingest(runId: string, entry: SequencedRunEvent): IngestResult {
    const stream = this.streams.get(runId);
    if (stream === undefined) return { status: 'unknown-run' };
    const parsed = runEventSchema.safeParse(entry.event);
    if (!parsed.success || !Number.isInteger(entry.seq) || entry.seq <= 0) {
      return { status: 'invalid' };
    }
    if (entry.seq <= stream.seq || stream.recent.some((item) => item.seq === entry.seq)) {
      return { status: 'duplicate', seq: entry.seq };
    }
    if (entry.seq > stream.seq + 1) {
      return { status: 'gap', seq: entry.seq, missingFrom: stream.seq + 1 };
    }
    const value = parsed.data;
    const next: SequencedRunEvent = { seq: entry.seq, event: value };
    stream.seq = entry.seq;
    stream.recent.push(next);
    if (stream.recent.length > this.recentLimit) {
      stream.recent.splice(0, stream.recent.length - this.recentLimit);
    }
    stream.lastState = value.state;
    stream.lastEvent = value;
    if (stream.subscribed) {
      stream.pending.push(next);
      if (stream.pending.length >= this.maxBatch) this.flush(stream);
      else this.schedule(stream);
    }
    return { status: 'applied', seq: entry.seq };
  }

  /**
   * Adopt a `run:snapshot` response after a gap: keep the highest seq, merge
   * recent events deduplicated by seq, and rebuild the last-state projection.
   */
  applySnapshot(
    runId: string,
    snapshot: {
      readonly lastSeq: number;
      readonly recent: readonly SequencedRunEvent[];
      readonly lastState?: RunState;
      readonly lastEvent?: RunEvent;
    },
  ): void {
    const stream = this.mustGet(runId);
    const bySeq = new Map<number, SequencedRunEvent>();
    for (const entry of [...stream.recent, ...snapshot.recent]) {
      if (entry.seq <= 0 || entry.seq > snapshot.lastSeq) continue;
      const parsed = runEventSchema.safeParse(entry.event);
      if (!parsed.success) continue;
      bySeq.set(entry.seq, { seq: entry.seq, event: parsed.data });
    }
    const recent = [...bySeq.values()]
      .sort((left, right) => left.seq - right.seq)
      .slice(-this.recentLimit);
    stream.recent.splice(0, stream.recent.length, ...recent);
    stream.seq = Math.max(stream.seq, snapshot.lastSeq);
    const last = recent.at(-1);
    if (last !== undefined) {
      stream.lastState = last.event.state;
      stream.lastEvent = last.event;
    }
    if (snapshot.lastState !== undefined && last === undefined)
      stream.lastState = snapshot.lastState;
    if (snapshot.lastEvent !== undefined && last === undefined)
      stream.lastEvent = snapshot.lastEvent;
  }

  /** 结束一次运行：立即冲刷并停止定时器，保留缓存供 `snapshot` 使用。 */
  finish(runId: string): void {
    const stream = this.streams.get(runId);
    if (stream === undefined) return;
    this.flush(stream);
    if (stream.timer !== undefined) {
      clearTimeout(stream.timer);
      stream.timer = undefined;
    }
  }

  dispose(): void {
    for (const stream of this.streams.values()) {
      clearTimeout(stream.timer);
      stream.timer = undefined;
      stream.pending.length = 0;
    }
    this.streams.clear();
  }

  private mustGet(runId: string): Stream {
    const stream = this.streams.get(runId);
    if (stream === undefined) {
      throw new Error(`unknown run stream: ${runId}`);
    }
    return stream;
  }

  private schedule(stream: Stream): void {
    if (stream.timer !== undefined) return;
    stream.timer = setTimeout(() => {
      stream.timer = undefined;
      this.flush(stream);
    }, this.batchMs);
  }

  private flush(stream: Stream): void {
    if (stream.timer !== undefined) {
      clearTimeout(stream.timer);
      stream.timer = undefined;
    }
    if (stream.pending.length === 0) return;
    const entries = stream.pending.splice(0, stream.pending.length);
    this.sendInBatches(stream, entries);
  }

  private sendInBatches(stream: Stream, entries: readonly SequencedRunEvent[]): void {
    for (let offset = 0; offset < entries.length; offset += this.maxBatch) {
      const batch = entries.slice(offset, offset + this.maxBatch);
      const first = batch[0];
      const last = batch.at(-1);
      if (first === undefined || last === undefined) continue;
      stream.deliveredUpTo = last.seq;
      this.sink.runEvent({
        runId: stream.runId,
        seqFrom: first.seq,
        seqTo: last.seq,
        events: batch,
        emittedAt: new Date(this.now()).toISOString(),
      });
    }
  }
}
