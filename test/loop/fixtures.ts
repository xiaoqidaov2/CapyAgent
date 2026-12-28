import { createHash } from 'node:crypto';
import type {
  EvidenceRef,
  FrameRef,
  RelPoint,
  SideEffectLevel,
} from '../../src/contracts/common.js';
import type {
  ClientArea,
  DeviceCapabilities,
  DevicePort,
  DragOptions,
  EnvFingerprint,
  Frame,
  InputDispatchResult,
  InputOptions,
  InputProbeResult,
  ProbePlan,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
  WindowFilter,
  WindowState,
  WindowSummary,
} from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type {
  ActOutput,
  AgentAction,
  CacheObservation,
  CallOptions,
  DecisionInput,
  ModelPort,
  ModelProfile,
  SummaryInput,
  SummaryOutput,
  TokenEstimate,
  Usage,
} from '../../src/contracts/model.js';
import type {
  LedgerValue,
  RunCheckpoint,
  RunEvent,
  RunRequest,
  StateLedger,
} from '../../src/contracts/run.js';
import type { ModelCallRecord, TraceStep } from '../../src/contracts/trace.js';
import type { Assertion, AssertionResult } from '../../src/contracts/workflow.js';
import type { ObservationRead } from '../../src/core/loop/loop.js';
import type {
  AuthorizationDecision,
  AuthorizationRequest,
  Clock,
  LoopPorts,
  ProbeOutcome,
} from '../../src/core/loop/ports.js';

/** Fixed start time so every ISO timestamp in a test run is reproducible. */
export const START_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

export class FakeClock implements Clock {
  private current = START_MS;
  private readonly advancePerCall: number;

  constructor(advancePerCall = 0) {
    this.advancePerCall = advancePerCall;
  }

  now(): number {
    const value = this.current;
    this.current += this.advancePerCall;
    return value;
  }

  set(value: number): void {
    this.current = value;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

export const HASH_A = 'a'.repeat(64);
export const HASH_B = 'b'.repeat(64);

export function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function assertion(label: string): Assertion {
  return {
    kind: 'template',
    templateId: label,
    region: { x: 0, y: 0, width: 1, height: 1 },
    threshold: 0.9,
  };
}

export function assertionResult(index: number, passed: boolean): AssertionResult {
  return passed
    ? { index, kind: 'template', passed: true, elapsedMs: 1 }
    : {
        index,
        kind: 'template',
        passed: false,
        elapsedMs: 1,
        failure: { reason: 'not found' },
      };
}

export function tapAction(
  x: number,
  y: number,
  overrides: Partial<{ sideEffect: SideEffectLevel; reason: string }> = {},
): AgentAction {
  return {
    kind: 'tap',
    target: { strategy: 'normalized', x, y },
    expectedPost: [assertion('post')],
    sideEffect: overrides.sideEffect ?? 'reversible',
    reason: overrides.reason ?? 'tap a control',
  };
}

export function doneAction(): AgentAction {
  return {
    kind: 'done',
    expectedPost: [],
    sideEffect: 'readOnly',
    reason: 'goal reached',
  };
}

export function screenshotAction(): AgentAction {
  return {
    kind: 'screenshot',
    expectedPost: [assertion('post')],
    sideEffect: 'readOnly',
    reason: 'look again',
  };
}

export const EMPTY_USAGE: Usage = {
  inputTokens: 10,
  outputTokens: 5,
  imageCount: 0,
  costUsd: null,
};

export function makeFrame(index: number, capturedAt = new Date(START_MS).toISOString()): Frame {
  const data = new Uint8Array([index % 256, 1, 2, 3]);
  return {
    data,
    mime: 'image/png',
    width: 1280,
    height: 720,
    space: 'screenshot',
    mode: 'frame_pool',
    capturedAt,
    captureMs: 1,
    contentHash: sha(`frame-${index}`),
  };
}

export const PROFILE: ModelProfile = {
  id: 'profile-test',
  endpointId: 'endpoint-test',
  modelId: 'model-test',
  credentialRef: 'credential-test',
  capabilities: {
    imageInput: true,
    structuredOutput: 'json_schema',
    portableSchema: true,
    contextWindowTokens: 128_000,
    maxOutputTokens: 2_000,
    streaming: false,
  },
};

export type ModelStep =
  | { kind: 'action'; action: AgentAction; usage?: Usage }
  | { kind: 'parse-failed' }
  | { kind: 'timeout' }
  | { kind: 'hang' };

/** Scripted `ModelPort`. `actAttempts` counts adapter-level tries, not calls. */
async function accountFakeModelCall(
  opts: CallOptions | undefined,
  fallbackModelVersion: string,
  usage: Usage,
): Promise<void> {
  const accounting = opts?.accounting;
  if (accounting?.ledger === undefined) return;
  const estimateInput = usage.inputTokens ?? 0;
  const ceiling =
    typeof accounting.ceiling === 'function'
      ? accounting.ceiling({ inputTokens: estimateInput, rawInputTokens: estimateInput, factor: 1 })
      : accounting.ceiling;
  const attemptId = await accounting.ledger.reserve(accounting.ref, ceiling);
  await accounting.ledger.settle(attemptId, {
    purpose: accounting.purpose,
    modelVersion: accounting.modelVersion ?? fallbackModelVersion,
    providerRequestId: null,
    status: 'ok',
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? null,
      cacheWriteTokens: usage.cacheWriteTokens ?? null,
      inputRelation: accounting.usageRelation ?? 'exclusive',
    },
    cost:
      usage.costUsd === null
        ? null
        : { amount: usage.costUsd, currency: 'USD', source: accounting.costSource ?? 'pricing' },
    durationMs: 0,
  });
}

export class FakeModel implements ModelPort {
  readonly profile: ModelProfile;
  readonly inputs: DecisionInput[] = [];
  readonly options: CallOptions[] = [];
  readonly summaryInputs: SummaryInput[] = [];
  calls = 0;
  actAttempts = 0;
  summarizeCalls = 0;
  private readonly steps: ModelStep[];
  private readonly usage: Usage;
  private readonly onAct: ((call: number) => void) | undefined;
  private readonly summaryResult: { text?: string; degraded?: boolean; error?: Error } | undefined;
  private readonly cache: CacheObservation | undefined;
  private readonly estimate: TokenEstimate | undefined;

  constructor(
    steps: ModelStep[],
    options: {
      usage?: Usage;
      onAct?: (call: number) => void;
      profile?: ModelProfile;
      /** Stage-summary behaviour for Issue #47 tests. */
      summary?: { text?: string; degraded?: boolean; error?: Error };
      /** Prompt-cache and token-estimate evidence returned by every act call. */
      cache?: CacheObservation;
      estimate?: TokenEstimate;
    } = {},
  ) {
    this.steps = steps;
    this.usage = options.usage ?? EMPTY_USAGE;
    this.onAct = options.onAct;
    this.profile = options.profile ?? PROFILE;
    this.summaryResult = options.summary;
    this.cache = options.cache;
    this.estimate = options.estimate;
  }

  async act(input: DecisionInput, opts: CallOptions): Promise<ActOutput> {
    this.calls += 1;
    this.inputs.push(input);
    this.options.push(opts);
    this.onAct?.(this.calls);
    const step = this.steps[this.calls - 1] ?? this.steps[this.steps.length - 1];
    if (step === undefined) throw new Error('FakeModel script exhausted');
    switch (step.kind) {
      case 'action':
        await accountFakeModelCall(opts, this.profile.modelId, step.usage ?? this.usage);
        return {
          action: step.action,
          rawText: JSON.stringify(step.action),
          usage: step.usage ?? this.usage,
          callId: `call-${this.calls}`,
          ...(this.cache === undefined ? {} : { cache: this.cache }),
          ...(this.estimate === undefined ? {} : { estimate: this.estimate }),
        };
      case 'parse-failed': {
        // The adapter owns the single parse retry (TRD §4.8).
        this.actAttempts += 2;
        if (opts.parseRetries !== 1) throw new Error('loop must allow one parse retry');
        throw new CapyAgentError(ERROR.MODEL_PARSE_FAILED, 'unparseable after one retry');
      }
      case 'timeout':
        throw new CapyAgentError(ERROR.MODEL_TIMEOUT, 'endpoint timed out', { retryable: true });
      case 'hang':
        return new Promise<ActOutput>((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        });
    }
  }

  async summarize(input: SummaryInput, opts: CallOptions): Promise<SummaryOutput> {
    this.summarizeCalls += 1;
    this.summaryInputs.push(input);
    await accountFakeModelCall(opts, this.profile.modelId, this.usage);
    if (this.summaryResult?.error !== undefined) throw this.summaryResult.error;
    return {
      text: this.summaryResult?.text ?? 'stage summary',
      usage: this.usage,
      callId: `sum-${this.summarizeCalls}`,
      degraded: this.summaryResult?.degraded ?? false,
    };
  }
}

export const CLIENT_AREA: ClientArea = { width: 1280, height: 720 };

export function makeProbeOutcome(overrides: Partial<ProbeOutcome> = {}): ProbeOutcome {
  const env: EnvFingerprint = {
    schemaVersion: 1,
    gameProfileRef: { id: 'game', version: '1.0.0', contentHash: HASH_A },
    windowClass: 'GameWindow',
    windowMode: 'windowed',
    clientArea: CLIENT_AREA,
    dpi: 96,
    screenshotSpace: { width: 1280, height: 720 },
    captureMode: 'frame_pool',
    displayHandleResolution: 'matched',
    monitorTopologySignature: 'mono',
    contentProtected: false,
    inputMode: 'post_message',
    maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
    piVersion: '1.8.0',
    binding: { package: 'binding', version: '1.0.0' },
    hostIntegrity: 'medium',
    gameIntegrity: 'medium',
    windowsBuild: '26100',
    recordedAt: new Date(START_MS).toISOString(),
  };
  return {
    inputMode: 'post_message',
    captureMode: 'frame_pool',
    cacheHit: false,
    evidenceRefs: [],
    envFingerprint: env,
    clientArea: CLIENT_AREA,
    recovery: { attempted: true, recovered: false, strategy: 'auto' },
    ...overrides,
  };
}

export type DeviceBehaviour = {
  /** Return an outcome override, throw, or abort the signal mid-call. */
  onClick?: (point: RelPoint, call: number) => InputDispatchResult | undefined;
  onScreenshot?: (call: number) => void;
  onWindowState?: (call: number) => void;
  window?: Partial<WindowState>;
  outcome?: InputDispatchResult['outcome'];
};

/** Minimal `DevicePort`; records every input and screenshot. */
export class FakeDevice implements DevicePort {
  clicks: RelPoint[] = [];
  keys: string[][] = [];
  screenshots = 0;
  stableCalls = 0;
  private stableBehaviour: { stable: boolean; observedChange: boolean } | undefined;
  windowQueries = 0;
  cancels = 0;
  private readonly behaviour: DeviceBehaviour;
  private readonly clock: Clock;
  private readonly frame: (call: number) => Frame;

  constructor(clock: Clock, behaviour: DeviceBehaviour = {}, frame?: (call: number) => Frame) {
    this.clock = clock;
    this.behaviour = behaviour;
    this.frame = frame ?? ((call) => makeFrame(call));
  }

  capabilities(): DeviceCapabilities {
    return {
      platform: 'windows',
      captureModes: ['frame_pool'],
      inputModes: ['post_message'],
      anchoredTouchAvailability: 'available',
      maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
      piVersion: '1.8.0',
      binding: { package: 'binding', version: '1.0.0' },
      windowsBuild: '26100',
    };
  }

  async listWindows(_filter: WindowFilter): Promise<WindowSummary[]> {
    return [];
  }

  async bind(): Promise<WindowBinding> {
    return {
      bindingId: 'binding-1',
      hwndHex: '0x1',
      pid: 1,
      title: 'Game',
      className: 'GameWindow',
      processName: 'game.exe',
      clientArea: CLIENT_AREA,
      dpi: 96,
      windowMode: 'windowed',
      minimized: false,
      boundAt: new Date(START_MS).toISOString(),
    };
  }

  async screenshot(_opts?: ScreenshotOptions): Promise<Frame> {
    this.screenshots += 1;
    this.behaviour.onScreenshot?.(this.screenshots);
    return this.frame(this.screenshots);
  }

  async screenshotStable(opts?: StableScreenshotOptions): Promise<StableFrame> {
    this.stableCalls += 1;
    const frame = await this.screenshot(opts);
    const stable = this.stableBehaviour?.stable ?? true;
    const observedChange = this.stableBehaviour?.observedChange ?? false;
    return { ...frame, stable, observedChange, polls: 1, elapsedMs: 7 };
  }

  /** 让用例决定这次稳定帧的判定（缺省为“已稳定、无变化”）。 */
  withStableResult(behaviour: { stable: boolean; observedChange: boolean }): this {
    this.stableBehaviour = behaviour;
    return this;
  }

  async click(point: RelPoint, _opts: InputOptions): Promise<InputDispatchResult> {
    this.clicks.push(point);
    const override = this.behaviour.onClick?.(point, this.clicks.length);
    if (override !== undefined) return override;
    return this.dispatch();
  }

  async drag(_from: RelPoint, _to: RelPoint, _opts: DragOptions): Promise<InputDispatchResult> {
    return this.dispatch();
  }

  async key(keys: string[], _opts: InputOptions): Promise<InputDispatchResult> {
    this.keys.push(keys);
    return this.dispatch();
  }

  async wait(_ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
  }

  async queryWindowState(): Promise<WindowState> {
    this.windowQueries += 1;
    this.behaviour.onWindowState?.(this.windowQueries);
    return {
      windowExists: true,
      minimized: false,
      foregroundHwndHex: '0x1',
      topmost: false,
      zOrderKey: 'z1',
      layered: false,
      opacity: null,
      cursor: { x: 0, y: 0 },
      clientArea: CLIENT_AREA,
      dpi: 96,
      sampledAt: new Date(START_MS).toISOString(),
      ...this.behaviour.window,
    };
  }

  async probeInput(_plan: ProbePlan, _signal?: AbortSignal): Promise<InputProbeResult> {
    throw new Error('probeInput is not used by the loop');
  }

  cancel(_reason: string): void {
    this.cancels += 1;
  }

  private dispatch(): InputDispatchResult {
    return {
      mode: 'post_message',
      dispatched: true,
      outcome: this.behaviour.outcome ?? 'sent',
      point: { x: 10, y: 10 },
      at: new Date(this.clock.now()).toISOString(),
      dispatchMs: 2,
    };
  }
}

export type Recorded = {
  events: RunEvent[];
  checkpoints: RunCheckpoint[];
  traceSteps: TraceStep[];
  modelCalls: ModelCallRecord[];
  authRequests: AuthorizationRequest[];
};

export type AssertionScript = (assertions: readonly Assertion[], call: number) => boolean;

export type HarnessOptions = {
  clock?: Clock;
  device?: FakeDevice;
  model?: ModelPort;
  probe?: () => Promise<ProbeOutcome>;
  assertionsPass?: AssertionScript;
  authorization?: (
    request: AuthorizationRequest,
  ) => AuthorizationDecision | Promise<AuthorizationDecision>;
  ledgerValue?: LedgerValue;
  onEvent?: (event: RunEvent, sink: EventSinkHandle) => void;
  onAssert?: (call: number) => void;
  observations?: (call: number) => ObservationRead;
};

export type EventSinkHandle = { abort: () => void };

export type Harness = {
  ports: LoopPorts;
  recorded: Recorded;
  device: FakeDevice;
  observationCalls: number;
};

/**
 * Fake `LoopPorts`: frames are hashed, trace steps numbered contiguously, and
 * assertion outcomes follow `assertionsPass` (goal assertions carry the label
 * `goal`, post-conditions `post`).
 */
export function makeHarness(options: HarnessOptions = {}): Harness {
  const clock = options.clock ?? new FakeClock();
  const device = options.device ?? new FakeDevice(clock);
  const recorded: Recorded = {
    events: [],
    checkpoints: [],
    traceSteps: [],
    modelCalls: [],
    authRequests: [],
  };
  const controller = new AbortController();
  const handle: EventSinkHandle = { abort: () => controller.abort() };
  let assertionCalls = 0;
  let seq = 0;
  const observationCalls = 0;

  const passes: AssertionScript =
    options.assertionsPass ??
    ((assertions) =>
      assertions.every((item) => 'templateId' in item && item.templateId === 'post'));

  const ports: LoopPorts = {
    clock,
    events: {
      emit: (event) => {
        recorded.events.push(event);
        options.onEvent?.(event, handle);
      },
    },
    frames: {
      put: async (frame: Frame): Promise<FrameRef> => ({
        sha256: frame.contentHash,
        relPath: `frames/${frame.contentHash.slice(0, 8)}.png`,
        width: frame.width,
        height: frame.height,
        space: 'screenshot',
        kind: 'full',
        capturedAt: frame.capturedAt,
      }),
    },
    trace: {
      get seq() {
        return seq;
      },
      appendStep: async (step: TraceStep): Promise<number> => {
        recorded.traceSteps.push(step);
        seq = step.seq;
        return step.seq;
      },
      appendModelCall: async (record: ModelCallRecord): Promise<void> => {
        recorded.modelCalls.push(record);
      },
    },
    checkpoints: {
      write: async (checkpoint: RunCheckpoint): Promise<void> => {
        recorded.checkpoints.push(checkpoint);
      },
    },
    assertions: {
      evaluate: async (args): Promise<{ passed: boolean; results: AssertionResult[] }> => {
        assertionCalls += 1;
        options.onAssert?.(assertionCalls);
        const passed = passes(args.assertions, assertionCalls);
        return {
          passed,
          results: args.assertions.map((_, index) => assertionResult(index, passed)),
        };
      },
    },
    probe: {
      run: async (): Promise<ProbeOutcome> => {
        if (options.probe !== undefined) return options.probe();
        return makeProbeOutcome();
      },
    },
    authorization: {
      request: async (request: AuthorizationRequest): Promise<AuthorizationDecision> => {
        recorded.authRequests.push(request);
        if (options.authorization !== undefined) return options.authorization(request);
        return { authId: `auth-${request.stepId}`, granted: true };
      },
    },
  };

  return {
    ports,
    recorded,
    device,
    get observationCalls() {
      return observationCalls;
    },
  };
}

export type HarnessWithObserver = Harness & {
  observer: { read: (args: unknown) => Promise<ObservationRead> };
};

/** Default observation: no anchors, no OCR, ledger untouched, no diff. */
export function makeObserver(read?: (call: number) => Partial<ObservationRead>): {
  read: (args: { ledger: StateLedger }) => Promise<ObservationRead>;
} {
  let calls = 0;
  return {
    read: async (args: { ledger: StateLedger }): Promise<ObservationRead> => {
      calls += 1;
      const extra = read?.(calls) ?? {};
      return {
        anchors: [],
        ocr: [],
        ledger: args.ledger,
        ledgerDiff: [],
        ...extra,
      };
    },
  };
}

export function makeRequest(overrides: Partial<RunRequest> = {}): RunRequest {
  const base: RunRequest = {
    schemaVersion: 1,
    sessionId: 'session-1',
    mode: 'explore',
    goal: { text: 'finish the tutorial', taskGoalType: 'tutorial' },
    gameProfileRef: { id: 'game', version: '1.0.0', contentHash: HASH_A },
    windowBindingId: 'binding-1',
    params: {},
    goalAssertions: [assertion('goal')],
    authorizationRefs: [],
    modelProfileId: 'profile-test',
  };
  return { ...base, ...overrides };
}

export function stateSequence(events: readonly RunEvent[]): string[] {
  const sequence: string[] = [];
  for (const event of events) {
    if (event.type === 'run.state') sequence.push(`${event.from}->${event.to}`);
  }
  return sequence;
}

export function eventsOfType<T extends RunEvent['type']>(
  events: readonly RunEvent[],
  type: T,
): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

export const EVIDENCE: EvidenceRef = { stepId: 'step-001' };
