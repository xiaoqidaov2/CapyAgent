import type { RelPoint } from '../../contracts/common.js';
import type {
  InputAction,
  InputActionKind,
  InputAxis,
  InputEvidence,
  InputMode,
  InputReceipt,
  InputRelease,
  MouseButton,
} from '../../contracts/device.js';
import { inputActionSchema, inputReceiptSchema } from '../../contracts/device.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { WindowLease } from '../../contracts/run-context.js';

/**
 * Trusted-host input session (0.2.0, T13; RF3).
 *
 * The model sees only the strict `InputAction` union (tap/move/drag/hold/wheel/
 * key/typeText): there is no raw down/up action, so a model can never leave a
 * key or pointer button pressed. The session is the one place that keeps the
 * pressed-input set for the desktop:
 *
 *   - every lease must be a live write lease with matching window identity;
 *   - cancel, focus loss, lease expiry and target loss are checked between
 *     segments (each bounded drag/move/hold is sliced into ≤ `segmentMs` pieces);
 *   - `finally` releases every input this action pressed, in reverse order,
 *     before the session is unlocked again;
 *   - a release failure disables desktop writes and asks for manual recovery
 *     instead of silently continuing with an unknown pressed state.
 *
 * The transport owns the actual hardware/binding calls. WindowsDevice exposes
 * one (`createInputTransport`); tests use a deterministic scripted transport.
 */

export type HeldInput =
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'button'; readonly button: MouseButton };

export type InputObservation = Omit<InputEvidence, 'observedAt'> & {
  readonly observedAt?: string;
};

export type InputTransport = {
  readonly mode: InputMode;
  /** Verify the lease's window identity and foreground focus; throw on loss. */
  check(lease: WindowLease): Promise<void>;
  press(input: HeldInput, point: RelPoint | undefined, signal: AbortSignal): Promise<void>;
  release(input: HeldInput): Promise<void>;
  move(to: RelPoint, durationMs: number, signal: AbortSignal): Promise<void>;
  scroll(point: RelPoint, axis: InputAxis, steps: number, signal: AbortSignal): Promise<void>;
  typeText(text: string, signal: AbortSignal): Promise<void>;
  observe?(): Promise<InputObservation | undefined>;
};

export type InputSessionOptions = {
  readonly transport: InputTransport;
  readonly clock?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Called once when a release failure disables desktop writes. */
  readonly onWriteDisabled?: (info: {
    readonly failed: readonly string[];
    readonly message: string;
  }) => void;
  /** Extra classifier: true routes the text to the human and never traces it. */
  readonly isSensitiveText?: (text: string) => boolean;
  /** Maximum slice for focus/cancel/lease checks during held gestures. */
  readonly segmentMs?: number;
};

const DEFAULT_SEGMENT_MS = 50;
const MOUSE_BUTTON_NAMES = new Set(['left', 'right', 'middle']);

function nowMs(clock: () => number): number {
  return clock();
}

function isoSafe(clock: () => number): string {
  return new Date(clock()).toISOString();
}

function cancelledError(): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_CANCELLED, 'input cancelled before completion');
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(cancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function labelOf(input: HeldInput): string {
  return input.kind === 'key' ? `key:${input.key}` : `button:${input.button}`;
}

function buttonForKeyOrButton(value: string): MouseButton | undefined {
  const lower = value.trim().toLowerCase();
  return MOUSE_BUTTON_NAMES.has(lower) ? (lower as MouseButton) : undefined;
}

function resolveHeldKeys(value: string): string[] {
  // A held key may itself be a chord (`ctrl+shift`); press in listed order,
  // and releaseHeld reverses the recorded stack.
  const parts = value
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length === 0 ? [value] : parts;
}

function fatalLeaseError(error: unknown): boolean {
  return (
    error instanceof CapyAgentError &&
    (error.code === ERROR.DEVICE_WINDOW_LOST ||
      error.code === ERROR.DEVICE_BINDING_MISMATCH ||
      error.code === ERROR.DEVICE_INPUT_UNAVAILABLE)
  );
}

function abortError(error: unknown): CapyAgentError {
  if (error instanceof CapyAgentError) return error;
  if (error instanceof Error && error.name === 'AbortError') return cancelledError();
  return new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'input transport failed', {
    cause: error,
  });
}

/**
 * Per-desktop input session. One session owns one write channel; call
 * `releaseAll()` on window switch, run cancel and process exit.
 */
export class InputSession {
  private readonly transport: InputTransport;
  private readonly clock: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly onWriteDisabled: InputSessionOptions['onWriteDisabled'];
  private readonly isSensitiveText: ((text: string) => boolean) | undefined;
  private readonly segmentMs: number;

  /** Pressed inputs in press order; releases walk from the end. */
  private readonly held: HeldInput[] = [];
  private readonly invalidatedLeases = new Set<string>();
  private readonly active = new Set<AbortController>();
  private disabledReason: string | undefined;

  constructor(options: InputSessionOptions) {
    this.transport = options.transport;
    this.clock = options.clock ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.onWriteDisabled = options.onWriteDisabled;
    this.isSensitiveText = options.isSensitiveText;
    this.segmentMs = Math.max(1, options.segmentMs ?? DEFAULT_SEGMENT_MS);
  }

  get mode(): InputMode {
    return this.transport.mode;
  }

  get writeDisabled(): boolean {
    return this.disabledReason !== undefined;
  }

  get writeDisabledReason(): string | undefined {
    return this.disabledReason;
  }

  get pressedCount(): number {
    return this.held.length;
  }

  /** Labels of currently pressed inputs, in press order (diagnostics/tests). */
  pressedInputs(): string[] {
    return this.held.map(labelOf);
  }

  /** Abort any in-flight gesture; its `finally` still releases pressed inputs. */
  cancel(): void {
    for (const controller of this.active) controller.abort();
  }

  /**
   * Perform one strict input action under a write lease. Sensitive typeText is
   * handed to the human and returns a redacted `not_sent` receipt; every other
   * path releases any inputs it pressed before returning or throwing.
   */
  async perform(
    rawAction: InputAction | unknown,
    lease: WindowLease,
    signal?: AbortSignal,
  ): Promise<InputReceipt> {
    const parsed = inputActionSchema.safeParse(rawAction);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `input action is invalid: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      );
    }
    const action = parsed.data;
    this.assertLease(lease);
    if (this.disabledReason !== undefined) {
      throw this.writeDisabledError();
    }

    const started = nowMs(this.clock);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (signal?.aborted === true) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    this.active.add(controller);

    const before = await this.safeObserve();
    try {
      if (action.kind === 'typeText' && this.isSensitive(action)) {
        const release: InputRelease = {
          ok: true,
          released: [],
          failed: [],
          writeDisabled: this.writeDisabled,
        };
        return inputReceiptSchema.parse({
          actionKind: action.kind,
          mode: this.transport.mode,
          dispatched: false,
          effect: 'not_sent',
          ...(before === undefined ? {} : { before }),
          release,
          handoff: 'human',
          redacted: true,
          dispatchMs: Math.max(0, nowMs(this.clock) - started),
          at: isoSafe(this.clock),
        });
      }

      let failure: unknown;
      let dispatched = false;
      try {
        await this.check(lease, controller.signal);
        await this.execute(action, lease, controller.signal);
        dispatched = true;
      } catch (error) {
        failure = aborter(error, controller.signal);
        if (fatalLeaseError(failure)) this.invalidatedLeases.add(lease.leaseId);
      }

      const release = await this.releaseHeldInternal();
      if (!release.ok) {
        const releaseFailure = this.releaseFailureError(release);
        if (failure === undefined) throw releaseFailure;
        throw failure;
      }
      if (failure !== undefined) throw failure;

      const after = await this.safeObserve();
      const changed =
        before?.frame !== undefined && after?.frame !== undefined
          ? before.frame.sha256 !== after.frame.sha256
          : undefined;
      return inputReceiptSchema.parse({
        actionKind: action.kind,
        mode: this.transport.mode,
        dispatched,
        effect: dispatched ? 'sent' : 'not_sent',
        ...(before === undefined ? {} : { before }),
        ...(after === undefined ? {} : { after }),
        ...(changed === undefined ? {} : { changed }),
        release,
        dispatchMs: Math.max(0, nowMs(this.clock) - started),
        at: isoSafe(this.clock),
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.active.delete(controller);
    }
  }

  /**
   * Release every input pressed by this session in reverse order. Any release
   * failure disables desktop writes and throws the manual-recovery error.
   */
  async releaseAll(): Promise<void> {
    const release = await this.releaseHeldInternal();
    if (!release.ok) throw this.releaseFailureError(release);
  }

  /* --------------------------------------------------------------- dispatch */

  private async execute(
    action: InputAction,
    lease: WindowLease,
    signal: AbortSignal,
  ): Promise<void> {
    switch (action.kind) {
      case 'tap': {
        for (let index = 0; index < action.count; index += 1) {
          const input: HeldInput = { kind: 'button', button: action.button };
          await this.press(input, action.point, lease, signal);
          await this.check(lease, signal);
          await this.releaseOne(input);
          if (index + 1 < action.count) await this.pause(10, lease, signal);
        }
        return;
      }
      case 'move':
        await this.movePath(action.to, action.to, action.durationMs, lease, signal);
        return;
      case 'drag': {
        await this.press({ kind: 'button', button: action.button }, action.from, lease, signal);
        await this.check(lease, signal);
        await this.movePath(action.from, action.to, action.durationMs, lease, signal);
        return;
      }
      case 'hold': {
        const button = buttonForKeyOrButton(action.keyOrButton);
        if (button !== undefined) {
          await this.press({ kind: 'button', button }, undefined, lease, signal);
        } else {
          for (const key of resolveHeldKeys(action.keyOrButton)) {
            await this.press({ kind: 'key', key }, undefined, lease, signal);
            await this.check(lease, signal);
          }
        }
        await this.holdDuration(action.durationMs, lease, signal);
        return;
      }
      case 'wheel':
        await this.check(lease, signal);
        await this.transport.scroll(action.point, action.axis, action.steps, signal);
        await this.check(lease, signal);
        return;
      case 'key': {
        for (const key of action.chord) {
          await this.press({ kind: 'key', key }, undefined, lease, signal);
          await this.check(lease, signal);
        }
        if (action.move !== undefined) {
          await this.movePath(
            action.move.to,
            action.move.to,
            action.move.durationMs,
            lease,
            signal,
            true,
          );
        } else {
          await this.pause(Math.min(this.segmentMs, 20), lease, signal);
        }
        return;
      }
      case 'typeText':
        await this.check(lease, signal);
        await this.transport.typeText(action.text, signal);
        await this.check(lease, signal);
        return;
    }
  }

  private async press(
    input: HeldInput,
    point: RelPoint | undefined,
    lease: WindowLease,
    signal: AbortSignal,
  ): Promise<void> {
    await this.check(lease, signal);
    this.held.push(input);
    try {
      await this.transport.press(input, point, signal);
    } catch (error) {
      throw aborter(error, signal);
    }
    await this.check(lease, signal);
  }

  private async releaseOne(input: HeldInput): Promise<InputRelease> {
    try {
      await this.transport.release(input);
      this.removeHeld(input);
      return {
        ok: true,
        released: [labelOf(input)],
        failed: [],
        writeDisabled: this.writeDisabled,
      };
    } catch {
      const release: InputRelease = {
        ok: false,
        released: [],
        failed: [labelOf(input)],
        writeDisabled: false,
        message: `failed to release ${labelOf(input)}`,
      };
      await this.releaseHeldInternal();
      return { ...release, writeDisabled: this.writeDisabled };
    }
  }

  private async releaseHeldInternal(): Promise<InputRelease> {
    const released: string[] = [];
    const failed: string[] = [];
    const snapshot = [...this.held];
    for (let index = snapshot.length - 1; index >= 0; index -= 1) {
      const input = snapshot[index];
      if (input === undefined) continue;
      try {
        await this.transport.release(input);
        released.push(labelOf(input));
        this.removeHeld(input);
      } catch {
        failed.push(labelOf(input));
      }
    }
    if (failed.length > 0) {
      const message = `failed to release ${failed.join(', ')}; desktop writes disabled, recover input manually`;
      if (this.disabledReason === undefined) {
        this.disabledReason = message;
        try {
          this.onWriteDisabled?.({ failed, message });
        } catch {
          // UI/native observers must not hide the release failure.
        }
      }
      return {
        ok: false,
        released,
        failed,
        writeDisabled: true,
        message,
      };
    }
    return { ok: true, released, failed, writeDisabled: this.writeDisabled };
  }

  private removeHeld(input: HeldInput): void {
    const index = this.held.lastIndexOf(input);
    if (index >= 0) this.held.splice(index, 1);
  }

  /* --------------------------------------------------------------- segments */

  private async movePath(
    from: RelPoint,
    to: RelPoint,
    durationMs: number,
    lease: WindowLease,
    signal: AbortSignal,
    relativeToCurrent = false,
  ): Promise<void> {
    const segments = Math.max(1, Math.ceil(durationMs / this.segmentMs));
    const slice = Math.max(1, Math.round(durationMs / segments));
    for (let index = 1; index <= segments; index += 1) {
      await this.check(lease, signal);
      const ratio = index / segments;
      const target: RelPoint = relativeToCurrent
        ? to
        : {
            x: from.x + (to.x - from.x) * ratio,
            y: from.y + (to.y - from.y) * ratio,
          };
      try {
        await this.transport.move(target, slice, signal);
      } catch (error) {
        throw aborter(error, signal);
      }
    }
  }

  private async holdDuration(
    durationMs: number,
    lease: WindowLease,
    signal: AbortSignal,
  ): Promise<void> {
    let remaining = durationMs;
    while (remaining > 0) {
      await this.check(lease, signal);
      const slice = Math.min(remaining, this.segmentMs);
      try {
        await this.sleep(slice, signal);
      } catch (error) {
        throw aborter(error, signal);
      }
      remaining -= slice;
    }
    await this.check(lease, signal);
  }

  private async pause(ms: number, lease: WindowLease, signal: AbortSignal): Promise<void> {
    await this.check(lease, signal);
    try {
      await this.sleep(ms, signal);
    } catch (error) {
      throw aborter(error, signal);
    }
  }

  /* --------------------------------------------------------------- guards */

  private assertLease(lease: WindowLease): void {
    if (lease.mode !== 'write') {
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        'input needs a write lease; read leases never dispatch',
      );
    }
    if (this.invalidatedLeases.has(lease.leaseId)) {
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        'lease was invalidated after focus/window loss; re-observe and acquire a fresh lease',
      );
    }
    if (Date.parse(lease.expiresAt) <= nowMs(this.clock)) {
      throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'input lease expired');
    }
  }

  private async check(lease: WindowLease, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw cancelledError();
    if (this.disabledReason !== undefined) throw this.writeDisabledError();
    this.assertLease(lease);
    try {
      await this.transport.check(lease);
    } catch (error) {
      const parsed = abortError(error);
      if (fatalLeaseError(parsed)) this.invalidatedLeases.add(lease.leaseId);
      throw parsed;
    }
    if (signal.aborted) throw cancelledError();
    this.assertLease(lease);
  }

  private isSensitive(action: Extract<InputAction, { kind: 'typeText' }>): boolean {
    if (action.sensitive === true) return true;
    try {
      return this.isSensitiveText?.(action.text) === true;
    } catch {
      return true; // Fail closed: a classifier failure is treated as sensitive.
    }
  }

  private async safeObserve(): Promise<InputEvidence | undefined> {
    if (this.transport.observe === undefined) return undefined;
    try {
      const observed = await this.transport.observe();
      if (observed === undefined) return undefined;
      return {
        ...observed,
        observedAt: observed.observedAt ?? isoSafe(this.clock),
      };
    } catch {
      return undefined;
    }
  }

  private writeDisabledError(): CapyAgentError {
    return new CapyAgentError(
      ERROR.DEVICE_INPUT_UNAVAILABLE,
      this.disabledReason ?? 'desktop writes disabled after release failure',
      { detail: 'release_failed' },
    );
  }

  private releaseFailureError(release: InputRelease): CapyAgentError {
    return new CapyAgentError(
      ERROR.DEVICE_INPUT_UNAVAILABLE,
      release.message ?? 'failed to release pressed input; recover manually',
      { detail: 'release_failed' },
    );
  }
}

function aborter(error: unknown, signal: AbortSignal): unknown {
  if (error instanceof CapyAgentError) return error;
  if (signal.aborted) return cancelledError();
  return abortError(error);
}

export function describeInputActionKind(kind: InputActionKind): string {
  return kind;
}
