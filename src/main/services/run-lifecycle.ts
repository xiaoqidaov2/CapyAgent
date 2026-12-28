import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { type ExecutionRef, executionRefSchema, type Receipt } from '../../contracts/execution.js';
import {
  appendLineDurable,
  isErrnoCode,
  KeyedQueue,
  writeFileAtomic,
} from '../../core/trace/fs-utils.js';

/**
 * Authoritative run/operation lifecycle (T07).
 *
 * Responsibilities:
 *  - idempotent command acceptance keyed by `requestId` (same id + same payload
 *    returns the original receipt, changed payload is rejected);
 *  - one run slot at a time: `starting → active → stopping →
 *    succeeded|failed|cancelled`;
 *  - persistence slot: `running → finishing → persisted → released`, with the
 *    slot never reused before the terminal record is durable (RF5);
 *  - failed terminal writes leave a recovery marker and keep the slot blocked
 *    until `retryTerminal()` succeeds;
 *  - `dispose()` stops accepting commands, cancels active handles, runs
 *    shutdown hooks (subtrees/hooks/input), flushes queued mutations, and marks
 *    the shutdown uncertain if the 10s cap is reached.
 */

export type LifecycleCommand = 'submit' | 'pause' | 'resume' | 'interrupt' | 'stop';
export type RunPhase = 'starting' | 'active' | 'stopping' | 'succeeded' | 'failed' | 'cancelled';
export type PersistencePhase = 'running' | 'finishing' | 'persisted' | 'released';
export type TerminalKind = 'succeeded' | 'failed' | 'cancelled';

export type TerminalRecord = {
  readonly schemaVersion: 1;
  readonly seq: number;
  readonly runId: string;
  readonly requestId: string;
  readonly terminal: TerminalKind;
  readonly errorCode?: string;
  readonly detail?: string;
  readonly at: string;
};

export type RecoveryMarker = {
  readonly schemaVersion: 1;
  readonly seq: number;
  readonly kind: 'terminal_persist_failed' | 'shutdown_timeout';
  readonly at: string;
  readonly runId?: string;
  readonly requestId?: string;
  readonly terminal?: TerminalKind;
  readonly errorCode?: string;
  readonly detail?: string;
  readonly uncertain: boolean;
  readonly retryable: boolean;
};

export type LifecycleHandle = {
  readonly runId?: string;
  /** Cleared as soon as the run reaches a terminal state. */
  readonly retryId?: string;
  readonly done?: Promise<unknown>;
  pause?(): void | Promise<void>;
  resume?(): void | Promise<void>;
  interrupt?(): void | Promise<void>;
  stop?(): void | Promise<void>;
  cancel?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
};

export type RunLifecycleControl = {
  readonly pause?: (handle: LifecycleHandle, ref: ExecutionRef) => void | Promise<void>;
  readonly resume?: (handle: LifecycleHandle, ref: ExecutionRef) => void | Promise<void>;
  readonly interrupt?: (handle: LifecycleHandle, ref: ExecutionRef) => void | Promise<void>;
  readonly stop?: (handle: LifecycleHandle, ref: ExecutionRef) => void | Promise<void>;
};

export type RunLifecycleShutdownHooks = {
  readonly cancelSubtrees?: () => void | Promise<void>;
  readonly cancelHooks?: () => void | Promise<void>;
  readonly releaseInput?: () => void | Promise<void>;
  readonly flush?: () => void | Promise<void>;
};

export type RunLifecycleOptions = {
  readonly start?: (
    ref: ExecutionRef,
    signal: AbortSignal,
  ) => LifecycleHandle | Promise<LifecycleHandle>;
  readonly control?: RunLifecycleControl;
  /** Persist one terminal record; must succeed before the slot is released. */
  readonly persistTerminal?: (record: TerminalRecord) => Promise<void>;
  /** Persist recovery/uncertainty marker; default appends under dataRoot. */
  readonly persistRecovery?: (marker: RecoveryMarker) => Promise<void>;
  readonly emitTerminal?: (record: TerminalRecord) => void;
  readonly emitRecovery?: (marker: RecoveryMarker) => void;
  readonly onPhase?: (phase: RunPhase, context: { readonly runId?: string }) => void;
  readonly onPersistence?: (
    phase: PersistencePhase,
    context: { readonly runId?: string; readonly terminal?: TerminalKind },
  ) => void;
  readonly shutdownHooks?: RunLifecycleShutdownHooks;
  readonly dataRoot?: string;
  readonly now?: () => number;
  /** Overall shutdown cap; defaults to 10 seconds. */
  readonly shutdownTimeoutMs?: number;
};

type ActiveRun = {
  runId: string;
  requestId: string;
  retryId: string | undefined;
  phase: RunPhase;
  persistence: PersistencePhase;
  handle: LifecycleHandle | undefined;
  abort: AbortController;
  terminal: TerminalRecord | undefined;
  terminalPersist: Promise<void> | undefined;
  recovery: RecoveryMarker | undefined;
  closed: boolean;
  released: PromiseWithResolvers<void>;
};

type SeenRequest = {
  readonly digest: string;
  readonly seq: number;
  readonly promise: Promise<Receipt<string>>;
};

const SAFE_DETAIL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function errorCodeOf(error: unknown): string {
  if (error instanceof CapyAgentError) return error.code;
  return ERROR.IPC_INTERNAL_ERROR;
}

function safeDetailOf(error: unknown): string | undefined {
  if (!(error instanceof CapyAgentError)) return undefined;
  const detail = (error as CapyAgentError & { detail?: unknown }).detail;
  return typeof detail === 'string' && SAFE_DETAIL.test(detail) ? detail : undefined;
}

function refDigest(ref: ExecutionRef, kind: LifecycleCommand): string {
  return sha256(
    JSON.stringify({
      kind,
      sessionId: ref.sessionId ?? null,
      runId: ref.runId ?? null,
      agentId: ref.agentId ?? null,
      stepId: ref.stepId ?? null,
      seq: ref.seq ?? null,
      configRev: ref.configRev ?? null,
    }),
  );
}

function rejectedReceipt(requestId: string, seq: number, code: string): Receipt<string> {
  return { requestId, seq, status: 'rejected', code };
}

function acceptedReceipt(requestId: string, seq: number, value: string): Receipt<string> {
  return { requestId, seq, status: 'accepted', value };
}

function terminalFromResult(result: unknown, error: unknown, stopping: boolean): TerminalKind {
  if (error !== undefined) {
    if (
      error instanceof Error &&
      (error.name === 'AbortError' ||
        (error instanceof CapyAgentError && error.code === ERROR.DEVICE_CANCELLED))
    ) {
      return 'cancelled';
    }
    return 'failed';
  }
  if (
    result !== undefined &&
    typeof result === 'object' &&
    result !== null &&
    'terminal' in result
  ) {
    const terminal = (result as { terminal?: unknown }).terminal;
    if (terminal === 'Done') return 'succeeded';
    if (terminal === 'Aborted') return 'cancelled';
    if (terminal === 'Failed' || terminal === 'BudgetExhausted') return 'failed';
  }
  if (stopping) return 'cancelled';
  return 'succeeded';
}

export class RunLifecycle {
  private readonly options: RunLifecycleOptions;
  private readonly now: () => number;
  private readonly queue = new KeyedQueue();
  private readonly seen = new Map<string, SeenRequest>();
  private readonly terminalList: TerminalRecord[] = [];
  private readonly recoveryList: RecoveryMarker[] = [];
  private readonly shutdownTimeoutMs: number;
  private current: ActiveRun | undefined;
  private commandSeq = 0;
  private terminalSeq = 0;
  private recoverySeq = 0;
  private accepting = true;
  private isDisposed = false;
  private shutdownWasIncomplete = false;
  private disposePromise: Promise<void> | undefined;

  constructor(options: RunLifecycleOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
  }

  get state(): {
    readonly phase: RunPhase | 'idle';
    readonly persistence: PersistencePhase | 'idle';
    readonly runId: string | undefined;
  } {
    return {
      phase: this.current?.phase ?? 'idle',
      persistence: this.current?.persistence ?? 'idle',
      runId: this.current?.runId,
    };
  }

  get terminalRecords(): readonly TerminalRecord[] {
    return [...this.terminalList];
  }

  get recoveryMarkers(): readonly RecoveryMarker[] {
    return [...this.recoveryList];
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  get shutdownIncomplete(): boolean {
    return this.shutdownWasIncomplete;
  }

  get active(): boolean {
    return this.current !== undefined && this.current.terminal === undefined;
  }

  get currentRecovery(): RecoveryMarker | undefined {
    return this.current?.recovery;
  }

  get retryId(): string | undefined {
    return this.current?.retryId;
  }

  /** Same-key serial queue; caller gets its own exception and the tail stays usable. */
  mutate<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.queue.run(key, fn);
  }

  async command(ref: ExecutionRef, kind: LifecycleCommand): Promise<Receipt<string>> {
    const parsed = executionRefSchema.safeParse(ref);
    if (!parsed.success) {
      const requestId =
        typeof (ref as { requestId?: unknown })?.requestId === 'string'
          ? (ref as { requestId: string }).requestId
          : '';
      return rejectedReceipt(requestId, 0, ERROR.CONTRACT_PARAM_INVALID);
    }
    const validRef = parsed.data;
    const digest = refDigest(validRef, kind);
    const existing = this.seen.get(validRef.requestId);
    if (existing !== undefined) {
      if (existing.digest !== digest) {
        return rejectedReceipt(validRef.requestId, existing.seq, ERROR.CONTRACT_PARAM_INVALID);
      }
      return existing.promise;
    }
    const seq = ++this.commandSeq;
    const promise = this.execute(validRef, kind, seq).catch((error: unknown) =>
      rejectedReceipt(validRef.requestId, seq, errorCodeOf(error)),
    );
    this.seen.set(validRef.requestId, { digest, seq, promise });
    return promise;
  }

  private async execute(
    ref: ExecutionRef,
    kind: LifecycleCommand,
    seq: number,
  ): Promise<Receipt<string>> {
    if (!this.accepting || this.isDisposed) {
      return rejectedReceipt(ref.requestId, seq, ERROR.RUN_TRANSITION_INVALID);
    }
    switch (kind) {
      case 'submit':
        return this.submit(ref, seq);
      case 'pause':
        return this.control(ref, seq, 'pause', 'paused');
      case 'resume':
        return this.control(ref, seq, 'resume', 'resumed');
      case 'interrupt':
        return this.control(ref, seq, 'interrupt', 'interrupted');
      case 'stop':
        return this.stop(ref, seq);
    }
  }

  private async submit(ref: ExecutionRef, seq: number): Promise<Receipt<string>> {
    // Wait for a finishing slot to become durable/released; never start a new
    // round while the previous terminal record is still being persisted.
    while (this.current !== undefined && this.current.terminal !== undefined) {
      const pending = this.current;
      try {
        await pending.terminalPersist;
      } catch (error) {
        return rejectedReceipt(ref.requestId, seq, errorCodeOf(error));
      }
      if (this.current !== pending) continue;
      if (pending.persistence === 'released') {
        if (this.current === pending) this.current = undefined;
        break;
      }
      // A retry may have replaced terminalPersist while we were awaiting.
      if (pending.recovery !== undefined) {
        return rejectedReceipt(ref.requestId, seq, ERROR.STORE_ATOMIC_WRITE_FAILED);
      }
    }
    if (!this.accepting || this.isDisposed) {
      return rejectedReceipt(ref.requestId, seq, ERROR.RUN_TRANSITION_INVALID);
    }
    if (this.current !== undefined) {
      return rejectedReceipt(ref.requestId, seq, ERROR.RUN_ALREADY_ACTIVE);
    }

    const start = this.options.start;
    if (start === undefined) {
      return rejectedReceipt(ref.requestId, seq, ERROR.RUN_TRANSITION_INVALID);
    }

    const abort = new AbortController();
    const run: ActiveRun = {
      runId: ref.runId ?? `run-${this.now().toString(36)}-${seq}`,
      requestId: ref.requestId,
      retryId: undefined,
      phase: 'starting',
      persistence: 'running',
      handle: undefined,
      abort,
      terminal: undefined,
      terminalPersist: undefined,
      recovery: undefined,
      closed: false,
      released: Promise.withResolvers<void>(),
    };
    void run.released.promise.catch(() => undefined);
    this.current = run;
    this.phase(run, 'starting');

    let handle: LifecycleHandle;
    try {
      handle = await start(ref, abort.signal);
    } catch (error) {
      this.phase(run, 'failed');
      await this.completeRun(run, undefined, error);
      return rejectedReceipt(ref.requestId, seq, errorCodeOf(error));
    }
    if (!this.accepting || this.isDisposed) {
      try {
        await handle.stop?.();
        await handle.cancel?.();
        await handle.dispose?.();
      } catch {
        // Shutdown is already in progress; the run can no longer be handed out.
      }
      run.phase = 'cancelled';
      run.handle = handle;
      await this.completeRun(run, { terminal: 'Aborted' }, undefined);
      return rejectedReceipt(ref.requestId, seq, ERROR.RUN_TRANSITION_INVALID);
    }

    run.handle = handle;
    run.runId = handle.runId ?? run.runId;
    run.retryId = handle.retryId;
    this.phase(run, 'active');

    if (handle.done !== undefined) {
      void Promise.resolve(handle.done).then(
        (result) => {
          void this.completeRun(run, result, undefined);
        },
        (error: unknown) => {
          void this.completeRun(run, undefined, error);
        },
      );
    }
    return acceptedReceipt(ref.requestId, seq, run.runId);
  }

  private async control(
    ref: ExecutionRef,
    seq: number,
    kind: 'pause' | 'resume' | 'interrupt',
    value: string,
  ): Promise<Receipt<string>> {
    const run = this.current;
    if (run === undefined || run.terminal !== undefined) {
      return rejectedReceipt(ref.requestId, seq, ERROR.RUN_TRANSITION_INVALID);
    }
    const controller = this.options.control?.[kind];
    const method = run.handle?.[kind];
    const action =
      controller !== undefined
        ? () => (run.handle === undefined ? undefined : controller(run.handle, ref))
        : method !== undefined
          ? () => method.call(run.handle)
          : undefined;
    if (action === undefined) {
      return rejectedReceipt(ref.requestId, seq, ERROR.RUN_TRANSITION_INVALID);
    }
    try {
      await action();
    } catch (error) {
      return rejectedReceipt(ref.requestId, seq, errorCodeOf(error));
    }
    return acceptedReceipt(ref.requestId, seq, value);
  }

  private async stop(ref: ExecutionRef, seq: number): Promise<Receipt<string>> {
    const run = this.current;
    if (run === undefined || run.terminal !== undefined) {
      return rejectedReceipt(ref.requestId, seq, ERROR.RUN_TRANSITION_INVALID);
    }
    if (run.phase === 'stopping') return acceptedReceipt(ref.requestId, seq, 'stopping');
    this.phase(run, 'stopping');
    const controller = this.options.control?.stop;
    try {
      if (controller !== undefined && run.handle !== undefined) {
        await controller(run.handle, ref);
      } else if (run.handle?.stop !== undefined) {
        await run.handle.stop();
      } else if (run.handle?.cancel !== undefined) {
        await run.handle.cancel();
      } else {
        run.abort.abort();
      }
    } catch (error) {
      await this.completeRun(run, undefined, error);
      return rejectedReceipt(ref.requestId, seq, errorCodeOf(error));
    }
    // Handles without an independent completion signal are cancelled once stop
    // returns, so a stop never leaves the slot occupied forever.
    if (run.handle?.done === undefined) {
      void this.completeRun(run, { terminal: 'Aborted' }, undefined);
    }
    return acceptedReceipt(ref.requestId, seq, 'stopping');
  }

  private phase(run: ActiveRun, next: RunPhase): void {
    run.phase = next;
    try {
      this.options.onPhase?.(next, { runId: run.runId });
    } catch {
      // Observer errors never break lifecycle transitions.
    }
  }

  private persistence(run: ActiveRun, next: PersistencePhase): void {
    run.persistence = next;
    try {
      this.options.onPersistence?.(next, {
        runId: run.runId,
        ...(run.terminal === undefined ? {} : { terminal: run.terminal.terminal }),
      });
    } catch {
      // Observer errors never break lifecycle transitions.
    }
  }

  private async completeRun(run: ActiveRun, result: unknown, error: unknown): Promise<void> {
    if (run.terminal !== undefined) return;
    const terminal = terminalFromResult(result, error, run.phase === 'stopping');
    const detail = error === undefined ? undefined : safeDetailOf(error);
    const record: TerminalRecord = {
      schemaVersion: 1,
      seq: ++this.terminalSeq,
      runId: run.runId,
      requestId: run.requestId,
      terminal,
      ...(error === undefined ? {} : { errorCode: errorCodeOf(error) }),
      ...(detail === undefined ? {} : { detail }),
      at: new Date(this.now()).toISOString(),
    };
    run.terminal = record;
    run.retryId = undefined;
    this.terminalList.push(record);
    this.phase(run, terminal);
    try {
      this.options.emitTerminal?.(record);
    } catch {
      // UI/hook observer errors must not interfere with disk persistence.
    }
    this.persistence(run, 'finishing');

    try {
      await this.closeHandle(run);
    } catch {
      // Closing a handle is best-effort; the terminal record still governs.
    }

    const persist = this.persistTerminal(record);
    run.terminalPersist = persist;
    try {
      await persist;
      this.persistence(run, 'persisted');
      this.persistence(run, 'released');
      if (this.current === run) this.current = undefined;
      run.released.resolve();
    } catch (error2) {
      const marker: RecoveryMarker = {
        schemaVersion: 1,
        seq: ++this.recoverySeq,
        kind: 'terminal_persist_failed',
        at: new Date(this.now()).toISOString(),
        runId: run.runId,
        requestId: run.requestId,
        terminal,
        ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
        detail: 'terminal_persist_failed',
        uncertain: true,
        retryable: true,
      };
      run.recovery = marker;
      this.recoveryList.push(marker);
      try {
        this.options.emitRecovery?.(marker);
      } catch {
        // ignore observer errors
      }
      try {
        await this.persistRecoveryMarker(marker);
      } catch {
        // Recovery marker persistence failure must not hide the original error.
      }
      // Surface the persistence error to this task's unhandled promise paths
      // but keep the slot blocked for explicit retry.
      void error2;
    }
  }

  /** Retry a failed terminal write; releases the slot only after it succeeds. */
  async retryTerminal(): Promise<boolean> {
    const run = this.current;
    if (run === undefined || run.terminal === undefined || run.terminalPersist === undefined) {
      return false;
    }
    if (run.recovery === undefined) return true;
    const persist = this.persistTerminal(run.terminal);
    run.terminalPersist = persist;
    try {
      await persist;
      run.recovery = undefined;
      this.persistence(run, 'persisted');
      this.persistence(run, 'released');
      if (this.current === run) this.current = undefined;
      run.released.resolve();
      return true;
    } catch (error) {
      const marker: RecoveryMarker = {
        schemaVersion: 1,
        seq: ++this.recoverySeq,
        kind: 'terminal_persist_failed',
        at: new Date(this.now()).toISOString(),
        runId: run.runId,
        requestId: run.requestId,
        terminal: run.terminal.terminal,
        ...(run.terminal.errorCode === undefined ? {} : { errorCode: run.terminal.errorCode }),
        detail: 'terminal_persist_failed',
        uncertain: true,
        retryable: true,
      };
      run.recovery = marker;
      this.recoveryList.push(marker);
      try {
        await this.persistRecoveryMarker(marker);
      } catch {
        // preserve original failure below
      }
      void error;
      return false;
    }
  }

  /** Wait for the active/finishing run to finish persistence and release its slot. */
  async waitForRelease(): Promise<void> {
    const run = this.current;
    if (run === undefined) return;
    if (run.terminalPersist !== undefined) {
      await run.terminalPersist.catch(() => undefined);
      if (this.current === run && run.recovery !== undefined) return;
    }
    await run.released.promise;
  }

  private async closeHandle(run: ActiveRun): Promise<void> {
    if (run.closed) return;
    run.closed = true;
    const handle = run.handle;
    if (handle === undefined) return;
    try {
      await handle.dispose?.();
    } catch {
      // ignore close errors; terminal state is still emitted/persisted
    }
  }

  private async persistTerminal(record: TerminalRecord): Promise<void> {
    if (this.options.persistTerminal !== undefined) {
      await this.options.persistTerminal(record);
      return;
    }
    const dataRoot = this.options.dataRoot;
    if (dataRoot === undefined) return;
    const dir = path.join(path.resolve(dataRoot), 'runs', encodeURIComponent(record.runId));
    await writeFileAtomic(path.join(dir, 'terminal.json'), `${JSON.stringify(record, null, 2)}\n`);
  }

  private async persistRecoveryMarker(marker: RecoveryMarker): Promise<void> {
    if (this.options.persistRecovery !== undefined) {
      await this.options.persistRecovery(marker);
      return;
    }
    const dataRoot = this.options.dataRoot;
    if (dataRoot === undefined) return;
    await appendLineDurable(
      path.join(path.resolve(dataRoot), 'lifecycle-recovery.jsonl'),
      `${JSON.stringify(marker)}\n`,
    );
  }

  /** Read persisted recovery markers (for restart reconciliation). */
  async loadRecoveryMarkers(): Promise<RecoveryMarker[]> {
    const dataRoot = this.options.dataRoot;
    if (dataRoot === undefined) return [...this.recoveryList];
    const file = path.join(path.resolve(dataRoot), 'lifecycle-recovery.jsonl');
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw error;
    }
    const markers: RecoveryMarker[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const raw = JSON.parse(trimmed) as Partial<RecoveryMarker>;
        if (raw.schemaVersion === 1 && typeof raw.kind === 'string' && typeof raw.at === 'string') {
          markers.push(raw as RecoveryMarker);
        }
      } catch {}
    }
    return markers;
  }

  /**
   * Stop accepting commands, cancel active work/hooks, release input, flush
   * queues, then return so the caller can quit. Idempotent and capped at 10s
   * by default; exceeding the cap persists an uncertain marker for restart
   * reconciliation instead of hanging application exit.
   */
  dispose(signal?: AbortSignal): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise;
    this.accepting = false;
    this.disposePromise = this.runDispose(signal);
    return this.disposePromise;
  }

  private async runDispose(signal?: AbortSignal): Promise<void> {
    const run = this.current;
    const hooks = this.options.shutdownHooks;
    const timeout = Promise.withResolvers<'timeout'>();
    // Awaited in the shutdown race; unref'ing would let a quiescent event loop
    // exit with the dispose promise still pending.
    const timer = setTimeout(() => timeout.resolve('timeout'), this.shutdownTimeoutMs);
    let abortListener: (() => void) | undefined;
    if (signal !== undefined) {
      if (signal.aborted) timeout.resolve('timeout');
      else {
        abortListener = () => timeout.resolve('timeout');
        signal.addEventListener('abort', abortListener, { once: true });
      }
    }

    const work = (async (): Promise<void> => {
      // 1. Cancel active run + subtrees/hooks and release input.
      if (run !== undefined && run.terminal === undefined) {
        await hooks?.cancelSubtrees?.();
        await hooks?.cancelHooks?.();
        try {
          if (run.handle?.stop !== undefined) await run.handle.stop();
          else if (run.handle?.cancel !== undefined) await run.handle.cancel();
          else run.abort.abort();
        } catch {
          // cancellation errors must not block shutdown drain
        }
        if (run.handle?.done === undefined) {
          void this.completeRun(run, { terminal: 'Aborted' }, undefined);
        }
      }
      await hooks?.releaseInput?.();
      // 2. Wait for the terminal record to persist and the slot to release.
      //    The outer timeout bounds a handle that refuses to settle.
      if (run !== undefined) {
        if (run.terminal === undefined) await run.released.promise;
        if (run.terminal !== undefined && run.terminalPersist !== undefined) {
          await run.terminalPersist.catch(() => undefined);
        }
      }
      // 3. Flush mutation queues and explicit shutdown flush hook.
      await this.queue.drain();
      await hooks?.flush?.();
    })();
    void work.catch(() => undefined);

    const outcome = await Promise.race([
      work.then(
        () => 'done' as const,
        () => 'done' as const,
      ),
      timeout.promise,
    ]);
    clearTimeout(timer);
    if (signal !== undefined && abortListener !== undefined) {
      signal.removeEventListener('abort', abortListener);
    }

    if (outcome === 'timeout') {
      this.shutdownWasIncomplete = true;
      const marker: RecoveryMarker = {
        schemaVersion: 1,
        seq: ++this.recoverySeq,
        kind: 'shutdown_timeout',
        at: new Date(this.now()).toISOString(),
        ...(run === undefined ? {} : { runId: run.runId, requestId: run.requestId }),
        ...(run?.terminal === undefined ? {} : { terminal: run.terminal.terminal }),
        detail: 'shutdown_timeout',
        uncertain: true,
        retryable: true,
      };
      this.recoveryList.push(marker);
      try {
        this.options.emitRecovery?.(marker);
      } catch {
        // ignore
      }
      try {
        await this.persistRecoveryMarker(marker);
      } catch {
        // best-effort marker
      }
      if (run !== undefined) {
        try {
          await this.closeHandle(run);
        } catch {
          // ignore
        }
      }
    }
    this.isDisposed = true;
  }
}

/** Re-exported shared keyed serializer for callers importing from this module. */
export { mutate } from '../../core/trace/fs-utils.js';

/** Generate a UUID usable as a requestId for a new client intent. */
export function newRequestId(): string {
  return randomUUID();
}
