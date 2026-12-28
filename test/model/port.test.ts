import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import type { AssistantMessage, Context, Model } from '@earendil-works/pi-ai';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { type DecisionInput, EMPTY_HISTORY_LAYER } from '../../src/contracts/model.js';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';
import { PiModelPort, type PiModelPortOptions, parseDsmlToolCall } from '../../src/model/port.js';
import { type RetryPolicy, sleepAbortable } from '../../src/model/retry.js';
import type { ModelChoice, ModelRuntime } from '../../src/model/runtime.js';
import { estimateContextTokens, TokenCalibration } from '../../src/model/tokens.js';

const ACTION_TEXT = JSON.stringify({
  kind: 'done',
  expectedPost: [],
  sideEffect: 'readOnly',
  reason: 'finished',
});

const AT = new Date(0).toISOString();

function decisionInput(): DecisionInput {
  return {
    mode: 'work',
    package: {
      constraints: {
        systemPolicy: 'Stay inside the workspace.',
        dangerousElements: [],
        tools: ['done'],
      },
      goal: {
        goalText: 'finish the task',
        taskGoalType: 'work',
        goalAssertions: [],
        authorizations: [],
      },
      skill: { sections: [] },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      observation: {
        frame: null,
        anchors: [],
        ocr: [],
        assertions: [],
        capturedAt: AT,
      },
      trajectory: { steps: [], summaries: [] },
      history: EMPTY_HISTORY_LAYER,
    },
    tools: ['done'],
  };
}

function assistant(
  text: string,
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
): AssistantMessage {
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'local',
    model: 'chat-1',
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead,
      cacheWrite,
      totalTokens: usage.input + usage.output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
  };
}

function httpError(status: number, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error(`endpoint returned HTTP ${status}`), {
    status,
    headers: new Headers(headers),
  });
}

type CompleteCall = { context: Context; options: Record<string, unknown> | undefined };

type Compat = {
  cacheControlFormat?: 'anthropic';
  promptCacheKeyMode?: 'auto' | 'enabled' | 'disabled';
};

async function openLedger(t: TestContext): Promise<AttemptLedger> {
  const dir = await mkdtemp(path.join(tmpdir(), 'capyagent-port-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return AttemptLedger.open({
    runDir: dir,
    clock: { now: () => Date.now() },
    runId: 'run-1',
  });
}

function makePort(
  handler: (call: number) => AssistantMessage | Promise<AssistantMessage>,
  options: {
    compat?: Compat;
    baseUrl?: string;
    liveFrame?: PiModelPortOptions['frameBytes'];
    maxRetryAfterMs?: number;
    sleeps?: number[];
    sleep?: RetryPolicy['sleep'];
    contextWindow?: number;
    calibration?: TokenCalibration;
    accounting?: PiModelPortOptions['accounting'];
  } = {},
) {
  const calls: CompleteCall[] = [];
  const contextWindow = options.contextWindow ?? 128_000;
  const wireModel = {
    id: 'chat-1',
    name: 'chat',
    api: 'openai-completions',
    provider: 'local',
    baseUrl: options.baseUrl ?? 'https://endpoint.example/v1',
    input: ['text'],
    contextWindow,
    maxTokens: 4096,
    ...(options.compat === undefined ? {} : { compat: options.compat }),
  } as unknown as Model<'openai-completions'>; // library Model has far more catalog fields than the port reads
  const runtime = {
    config: { endpointId: 'local' },
    modelFor: () => wireModel,
    models: {
      complete: async (_model: unknown, context: Context, wire: Record<string, unknown>) => {
        calls.push({ context, options: wire });
        return handler(calls.length);
      },
    },
  } as unknown as ModelRuntime;
  const choice: ModelChoice = {
    id: 'chat-1',
    name: 'chat',
    contextWindow,
    maxOutputTokens: 4096,
    imageInput: options.liveFrame !== undefined,
    inputPerMTok: 1,
    outputPerMTok: 2,
    cacheReadPerMTok: 0.1,
    cacheWritePerMTok: 0.5,
  };
  const sleeps = options.sleeps ?? [];
  let callSeq = 0;
  const port = new PiModelPort({
    runtime,
    choice,
    frameBytes: options.liveFrame ?? (async () => undefined),
    leaseBoundFrames: options.liveFrame !== undefined,
    nextCallId: () => {
      callSeq += 1;
      return `call-${callSeq}`;
    },
    pricing: {
      inputPerMTok: 1,
      outputPerMTok: 2,
      cacheReadPerMTok: 0.1,
      cacheWritePerMTok: 0.5,
    },
    retry: {
      sleep:
        options.sleep ??
        (async (ms) => {
          sleeps.push(ms);
        }),
      random: () => 0,
      ...(options.maxRetryAfterMs === undefined
        ? {}
        : { maxRetryAfterMs: options.maxRetryAfterMs }),
    },
    ...(options.accounting === undefined ? {} : { accounting: options.accounting }),
    ...(options.calibration === undefined ? {} : { calibration: options.calibration }),
  });
  return { port, calls, sleeps };
}

function callOptions(signal = new AbortController().signal) {
  return { signal, timeoutMs: 5_000, parseRetries: 1 as const, sessionId: 'session-1' };
}

function frameDecision(): DecisionInput {
  const input = decisionInput();
  input.package.observation.frame = {
    sha256: 'a'.repeat(64),
    relPath: 'sample.png',
    width: 1,
    height: 1,
    space: 'screenshot',
    kind: 'full',
    capturedAt: AT,
  };
  return input;
}

test('a GUI retry never resends a screen image after its lease expires', async () => {
  let valid = true;
  const data = new Uint8Array([1, 2, 3]);
  const sent: boolean[] = [];
  const { port, calls } = makePort(
    (attempt) => {
      const message = calls.at(-1)?.context.messages.at(-1);
      sent.push(
        message?.role === 'user' &&
          Array.isArray(message.content) &&
          message.content.some((part) => part.type === 'image'),
      );
      if (attempt === 1) {
        valid = false;
        throw httpError(429, { 'retry-after': '0' });
      }
      return assistant(ACTION_TEXT, { input: 10, output: 2 });
    },
    { liveFrame: async () => (valid ? data : undefined) },
  );
  await port.act(frameDecision(), callOptions());
  assert.deepEqual(sent, [true, false]);
});

test('a GUI parse retry whose screen frame expires during reservation sends and accounts for text only', async (t) => {
  const ledger = await openLedger(t);
  const data = new Uint8Array([1, 2, 3]);
  let clock = 0;
  const expiresAt = 2_000;
  let reservations = 0;
  const sent: string[][] = [];
  const { port, calls } = makePort(
    (attempt) => {
      const message = calls.at(-1)?.context.messages.at(-1);
      assert.equal(message?.role, 'user');
      sent.push(
        typeof message.content === 'string'
          ? []
          : message.content.flatMap((part) => (part.type === 'image' ? [part.data] : [])),
      );
      return assistant(attempt === 1 ? 'invalid JSON' : ACTION_TEXT, { input: 10, output: 2 });
    },
    { liveFrame: async () => (clock < expiresAt ? data : undefined) },
  );

  const result = await port.act(frameDecision(), {
    ...callOptions(),
    accounting: {
      ledger: {
        async reserve(ref, ceiling) {
          const attemptId = await ledger.reserve(ref, ceiling);
          if (++reservations === 2) clock = expiresAt;
          return attemptId;
        },
        settle: (id, outcome) => ledger.settle(id, outcome),
      },
      ref: { requestId: 'frame-expires-during-reserve', runId: 'run-1', agentId: 'main' },
      purpose: 'act',
      ceiling: (estimate) => ({ maxInputTokens: estimate.inputTokens, maxOutputTokens: 4096 }),
    },
  });

  assert.deepEqual(sent, [['AQID'], []]);
  const finalCall = calls.at(-1);
  assert.ok(finalCall);
  assert.equal(result.estimate?.rawInputTokens, estimateContextTokens(finalCall.context));
  const attempts = await ledger.listAttempts();
  assert.deepEqual(
    attempts.map((attempt) => attempt.outcome?.status),
    ['parse_failed', 'ok'],
  );
  assert.equal(attempts[1]?.attemptId, result.attemptId);
  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.tokensUsed, 24);
  assert.equal(snapshot.reservedTokens, 0);
  assert.deepEqual(snapshot.pendingReconciliation, []);
});

test('a binding rejected during GUI screen revalidation settles the unsent reservation without charge', async (t) => {
  const ledger = await openLedger(t);
  let valid = true;
  const bindingError = new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'window no longer bound');
  const data = new Uint8Array([1, 2, 3]);
  const { port, calls } = makePort(() => assistant(ACTION_TEXT, { input: 10, output: 2 }), {
    async liveFrame() {
      if (!valid) throw bindingError;
      return data;
    },
  });

  await assert.rejects(
    port.act(frameDecision(), {
      ...callOptions(),
      accounting: {
        ledger: {
          async reserve(ref, ceiling) {
            const attemptId = await ledger.reserve(ref, ceiling);
            valid = false;
            return attemptId;
          },
          settle: (id, outcome) => ledger.settle(id, outcome),
        },
        ref: { requestId: 'frame-binding-invalid', runId: 'run-1', agentId: 'main' },
        purpose: 'act',
        ceiling: { maxInputTokens: 500, maxOutputTokens: 100 },
      },
    }),
    (error: unknown) => error === bindingError,
  );

  assert.equal(calls.length, 0);
  assert.deepEqual(
    (await ledger.listAttempts()).map((attempt) => attempt.outcome?.status),
    ['request_failed'],
  );
  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.tokensUsed, 0);
  assert.equal(snapshot.reservedTokens, 0);
  assert.deepEqual(snapshot.pendingReconciliation, []);
});

test('a 429 retries after Retry-After and succeeds', async () => {
  const { port, calls, sleeps } = makePort((call) => {
    if (call === 1) throw httpError(429, { 'retry-after': '0.01' });
    return assistant(ACTION_TEXT, { input: 10, output: 2 });
  });

  const result = await port.act(decisionInput(), callOptions());

  assert.equal(result.action.kind, 'done');
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [10]);
});

test('5xx retries use exponential backoff', async () => {
  const { port, calls, sleeps } = makePort((call) => {
    if (call <= 2) throw httpError(503);
    return assistant(ACTION_TEXT, { input: 10, output: 2 });
  });

  const result = await port.act(decisionInput(), callOptions());

  assert.equal(result.action.kind, 'done');
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [500, 1000]);
});

test('a network failure retries', async () => {
  const { port, calls } = makePort((call) => {
    if (call === 1) {
      throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
    }
    return assistant(ACTION_TEXT, { input: 10, output: 2 });
  });

  const result = await port.act(decisionInput(), callOptions());

  assert.equal(result.action.kind, 'done');
  assert.equal(calls.length, 2);
});

test('401 fails immediately without a retry', async () => {
  const { port, calls, sleeps } = makePort(() => {
    throw httpError(401);
  });

  await assert.rejects(
    port.act(decisionInput(), callOptions()),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.MODEL_AUTH_FAILED,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test('a server-requested delay above the cap fails instead of blocking', async () => {
  const { port, calls } = makePort(
    () => {
      throw httpError(429, { 'retry-after': '1' });
    },
    { maxRetryAfterMs: 50 },
  );

  await assert.rejects(
    port.act(decisionInput(), callOptions()),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.MODEL_REQUEST_FAILED,
  );
  assert.equal(calls.length, 1);
});

test('abort during the call is not retried', async () => {
  const controller = new AbortController();
  const { port, calls } = makePort(() => {
    controller.abort();
    throw httpError(429);
  });

  await assert.rejects(port.act(decisionInput(), callOptions(controller.signal)));
  assert.equal(calls.length, 1);
});

test('a decision over the context window never reserves or sends despite downward calibration', async (t) => {
  const ledger = await openLedger(t);
  const calibration = new TokenCalibration();
  calibration.observe(4_000, 1_000);
  const { port, calls } = makePort(() => assistant(ACTION_TEXT, { input: 10, output: 2 }), {
    contextWindow: 8_192,
    calibration,
  });
  const input = decisionInput();
  input.package.goal.goalText = 'x'.repeat(18_000);

  await assert.rejects(
    port.act(input, {
      ...callOptions(),
      accounting: {
        ledger,
        ref: { requestId: 'oversize', runId: 'run-1', agentId: 'main' },
        purpose: 'act',
        ceiling: { maxInputTokens: 20_000, maxOutputTokens: 10 },
      },
    }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED &&
      error.detail === 'context_window_exceeded',
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(await ledger.listAttempts(), []);
});

test('a pre-aborted decision neither reserves an attempt nor invokes completion', async (t) => {
  const ledger = await openLedger(t);
  const { port, calls } = makePort(() => assistant(ACTION_TEXT, { input: 10, output: 2 }));
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    port.act(decisionInput(), {
      ...callOptions(controller.signal),
      accounting: {
        ledger,
        ref: { requestId: 'cancel-before-reserve', runId: 'run-1', agentId: 'main' },
        purpose: 'act',
        ceiling: { maxInputTokens: 500, maxOutputTokens: 100 },
      },
    }),
    /aborted/u,
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(await ledger.listAttempts(), []);
});

test('a decision deadline expiring during reservation settles the unsent attempt as a timeout', async (t) => {
  const ledger = await openLedger(t);
  const { port, calls } = makePort(() => assistant(ACTION_TEXT, { input: 10, output: 2 }));
  const controller = new AbortController();
  const deadline = new CapyAgentError(ERROR.MODEL_TIMEOUT, 'decision deadline exceeded');

  await assert.rejects(
    port.act(decisionInput(), {
      ...callOptions(controller.signal),
      accounting: {
        ledger: {
          async reserve(ref, ceiling) {
            const attempt = await ledger.reserve(ref, ceiling);
            controller.abort(deadline);
            return attempt;
          },
          settle: (id, outcome) => ledger.settle(id, outcome),
        },
        ref: { requestId: 'timeout-during-reserve', runId: 'run-1', agentId: 'main' },
        purpose: 'act',
        ceiling: { maxInputTokens: 500, maxOutputTokens: 100 },
      },
    }),
    (error: unknown) => error === deadline,
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(
    (await ledger.listAttempts()).map((attempt) => attempt.outcome?.status),
    ['timeout'],
  );
  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.tokensUsed, 0);
  assert.equal(snapshot.reservedTokens, 0);
  assert.deepEqual(snapshot.pendingReconciliation, []);
});

test('a non-chat attempt timeout also aborts the transport signal', {
  timeout: 1_000,
}, async () => {
  const { port, calls } = makePort(() => new Promise<AssistantMessage>(() => {}));

  await assert.rejects(
    port.act(decisionInput(), { ...callOptions(), timeoutMs: 0 }),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.MODEL_TIMEOUT,
  );
  assert.equal(calls.length, 1);
  const wireSignal = calls[0]?.options?.signal;
  assert.ok(wireSignal instanceof AbortSignal && wireSignal.aborted);
});

test('a decision deadline during Retry-After stops further sends and preserves the timeout', async () => {
  const controller = new AbortController();
  const deadline = new CapyAgentError(ERROR.MODEL_TIMEOUT, 'decision deadline exceeded');
  const { port, calls } = makePort(
    () => {
      throw httpError(429, { 'retry-after': '0' });
    },
    {
      sleep(ms, signal) {
        controller.abort(deadline);
        return sleepAbortable(ms, signal);
      },
    },
  );
  await assert.rejects(
    port.act(decisionInput(), callOptions(controller.signal)),
    (error: unknown) => error === deadline,
  );
  assert.equal(calls.length, 1);
});

test('provider cache reads and cache prices are recorded honestly', async () => {
  const { port, calls } = makePort(
    () => assistant(ACTION_TEXT, { input: 100, output: 20, cacheRead: 900, cacheWrite: 50 }),
    { compat: { cacheControlFormat: 'anthropic' } },
  );

  const result = await port.act(decisionInput(), callOptions());

  assert.equal(result.usage.inputTokens, 100);
  assert.equal(result.usage.cacheReadTokens, 900);
  assert.equal(result.usage.cacheWriteTokens, 50);
  assert.deepEqual(result.cache, { mode: 'cache_control', status: 'hit' });
  // 100×1 + 20×2 + 900×0.1 + 50×0.5 micro-dollars.
  assert.equal(result.usage.costUsd, (100 * 1 + 20 * 2 + 900 * 0.1 + 50 * 0.5) / 1_000_000);
  // Re-billing the cached 950 tokens at the full input rate would cost more.
  assert.ok((result.usage.costUsd ?? 0) < ((100 + 950) * 1 + 20 * 2) / 1_000_000);
  assert.equal(calls[0]?.options?.cacheRetention, 'short');
  assert.equal(typeof calls[0]?.options?.sessionId, 'string');
});

test('an endpoint declaring prompt-cache-key support gets a session-scoped key', async () => {
  const { port, calls } = makePort(() => assistant(ACTION_TEXT, { input: 100, output: 20 }), {
    compat: { promptCacheKeyMode: 'enabled' },
  });

  const result = await port.act(decisionInput(), callOptions());

  assert.deepEqual(result.cache, { mode: 'prompt_cache_key', status: 'miss' });
  assert.equal(calls[0]?.options?.cacheRetention, 'short');
  assert.match(String(calls[0]?.options?.sessionId), /^capyagent-[0-9a-f]{32}$/);
});

test('an endpoint with no cache capability records unsupported, not a fake miss', async () => {
  const { port, calls } = makePort(() => assistant(ACTION_TEXT, { input: 100, output: 20 }));

  const result = await port.act(decisionInput(), callOptions());

  assert.deepEqual(result.cache, { mode: 'none', status: 'unsupported' });
  assert.equal(calls[0]?.options?.cacheRetention, undefined);
});

test('the provider SDK implicit retry is disabled; the port retry loop is the only retry source', async () => {
  const { port, calls, sleeps } = makePort((call) => {
    if (call === 1) throw httpError(429, { 'retry-after': '0' });
    return assistant(ACTION_TEXT, { input: 10, output: 2 });
  });

  await port.act(decisionInput(), callOptions());

  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [0]);
  assert.ok(calls.every((call) => call.options?.maxRetries === 0));
});

test('badJsonThenSuccess counts both sends, including the parse retry and cache input', async (t) => {
  const ledger = await openLedger(t);
  const { port, calls } = makePort((call) => {
    if (call === 1) return assistant('not json', { input: 100, output: 10 });
    // Provider prompt_tokens 120 includes 40 cache-read; pi-ai normalizes input
    // to 80 fresh tokens. 100+10 + 80+40+20 = 250.
    return {
      ...assistant(ACTION_TEXT, { input: 80, output: 20, cacheRead: 40 }),
      responseId: 'provider-request-2',
    };
  });

  const result = await port.act(decisionInput(), {
    ...callOptions(),
    accounting: {
      ledger,
      ref: { requestId: 'req-1', runId: 'run-1', agentId: 'main' },
      purpose: 'act',
      ceiling: { maxInputTokens: 200, maxOutputTokens: 100 },
    },
  });

  assert.equal(calls.length, 2);
  assert.ok(result.attemptId !== undefined);
  assert.equal(result.providerRequestId, 'provider-request-2');
  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.attempts, 2);
  assert.equal(snapshot.tokensUsed, 250);
  assert.deepEqual(snapshot.tokensByCategory, {
    uncachedInputTokens: 180,
    cacheReadTokens: 40,
    cacheWriteTokens: 0,
    outputTokens: 30,
  });
  assert.equal(snapshot.pendingReconciliation.length, 0);
  const attempts = await ledger.listAttempts();
  assert.deepEqual(
    attempts.map((attempt) => attempt.outcome?.status),
    ['parse_failed', 'ok'],
  );
  assert.equal(attempts[0]?.outcome?.usage?.inputRelation, 'exclusive');
  assert.equal(attempts[1]?.attemptId, result.attemptId);
  assert.equal(attempts[1]?.outcome?.providerRequestId, 'provider-request-2');
});

test('a retried failed send is settled separately from the successful send', async (t) => {
  const ledger = await openLedger(t);
  const { port, calls } = makePort((call) => {
    if (call === 1) throw httpError(429, { 'retry-after': '0' });
    return assistant(ACTION_TEXT, { input: 30, output: 5 });
  });

  await port.act(decisionInput(), {
    ...callOptions(),
    accounting: {
      ledger,
      ref: { requestId: 'req-network', runId: 'run-1', agentId: 'main' },
      purpose: 'act',
      ceiling: (estimate) => {
        assert.ok(estimate.inputTokens > 0);
        return { maxInputTokens: 100, maxOutputTokens: 50 };
      },
    },
  });

  assert.equal(calls.length, 2);
  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.attempts, 2);
  assert.equal(snapshot.tokensUsed, 35);
  assert.equal(snapshot.reservedTokens, 150);
  assert.equal(snapshot.pendingReconciliation.length, 1);
  const attempts = await ledger.listAttempts();
  assert.equal(attempts[0]?.outcome?.status, 'request_failed');
  assert.equal(attempts[1]?.outcome?.status, 'ok');
  assert.equal(attempts[0]?.attemptId, snapshot.pendingReconciliation[0]);
});

test('summarize uses the port accounting ledger and records unreported directory usage', async (t) => {
  const ledger = await openLedger(t);
  const { port, calls } = makePort(
    (call) =>
      call === 1
        ? { ...assistant('short summary', { input: 20, output: 5 }), responseId: 'sum-1' }
        : assistant('directory listing', { input: 0, output: 0 }),
    { accounting: { ledger, modelVersion: 'chat-1' } },
  );

  const summary = await port.summarize(
    { steps: [], previousSummaries: [], maxTokens: 100 },
    {
      ...callOptions(),
      accounting: {
        ref: { requestId: 'sum-req', runId: 'run-1', agentId: 'main' },
        purpose: 'history_summary',
        ceiling: { maxInputTokens: 50, maxOutputTokens: 20 },
      },
    },
  );
  assert.equal(summary.text, 'short summary');
  assert.ok(summary.attemptId !== undefined);
  assert.equal(summary.providerRequestId, 'sum-1');

  const directory = await port.summarize(
    { steps: [], previousSummaries: [], maxTokens: 100 },
    {
      ...callOptions(),
      accounting: {
        ref: { requestId: 'dir-req', runId: 'run-1', agentId: 'main' },
        purpose: 'directory',
        ceiling: { maxInputTokens: 20, maxOutputTokens: 4 },
      },
    },
  );
  assert.equal(directory.text, 'directory listing');
  assert.ok(directory.attemptId !== undefined);

  assert.equal(calls.length, 2);
  const snapshot = await ledger.snapshot();
  assert.equal(snapshot.attempts, 2);
  assert.equal(snapshot.tokensUsed, 25);
  assert.equal(snapshot.reservedTokens, 24);
  assert.equal(snapshot.unknownTokenAttempts, 1);
  const attempts = await ledger.listAttempts();
  assert.equal(attempts[0]?.outcome?.purpose, 'history_summary');
  assert.equal(attempts[0]?.outcome?.modelVersion, 'chat-1');
  assert.equal(attempts[0]?.outcome?.providerRequestId, 'sum-1');
  assert.equal(attempts[1]?.outcome?.purpose, 'directory');
  assert.equal(attempts[1]?.outcome?.usage, null);
  assert.equal(attempts[1]?.outcome?.cost, null);
});

test('the request estimate converges on provider usage within 20%', async () => {
  const { port } = makePort(() => assistant(ACTION_TEXT, { input: 1000, output: 20 }));
  const input = decisionInput();

  const first = await port.act(input, callOptions());
  const second = await port.act(input, callOptions());

  assert.ok(first.estimate !== undefined);
  assert.ok(second.estimate !== undefined);
  const actual =
    (second.usage.inputTokens ?? 0) +
    (second.usage.cacheReadTokens ?? 0) +
    (second.usage.cacheWriteTokens ?? 0);
  assert.ok(actual > 0);
  assert.ok(
    Math.abs(second.estimate.inputTokens - actual) / actual < 0.2,
    `estimate ${second.estimate.inputTokens} vs usage ${actual}`,
  );
  assert.ok(second.estimate.rawInputTokens > 0);
  assert.ok(second.estimate.factor > 0);
});

test('DSML tool markup parses into an action record, not a final answer', () => {
  const text = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="shell">',
    '<｜DSML｜ parameter name="command" string="true">echo hi && ls</｜DSML｜ parameter>',
    '<｜DSML｜ parameter name="timeoutMs" string="false">60000</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
  ].join('\n');
  assert.deepEqual(parseDsmlToolCall(text), {
    kind: 'shell',
    command: 'echo hi && ls',
    timeoutMs: 60000,
  });
  assert.equal(parseDsmlToolCall('普通答复，没有工具标记'), undefined);
});
