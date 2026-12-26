import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { MemoryCredentialVault } from '../../src/app/credential-vault.js';
import type { ChatContext } from '../../src/cli/chat-context.js';
import { createChatModel, modelCommand } from '../../src/cli/composition-model.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  type CallOptions,
  type DecisionInput,
  EMPTY_HISTORY_LAYER,
} from '../../src/contracts/model.js';
import { estimateImageTokens } from '../../src/contracts/tokens.js';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';
import { PiModelPort } from '../../src/model/port.js';
import { createModelRuntimeFromSnapshot } from '../../src/model/runtime.js';

const FIXTURE_KEY = 'fixture-only-not-a-credential';
const AT = new Date(0).toISOString();
const PNG_DATA =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG = Buffer.from(PNG_DATA, 'base64');
const FINISH = { kind: 'done', expectedPost: [], sideEffect: 'readOnly', reason: '这是中文答复。' };
const MODEL_ID = 'fixture-model';

function decision(tools: DecisionInput['tools'] = ['done']): DecisionInput {
  return {
    mode: 'work',
    package: {
      constraints: {
        tools,
        systemPolicy: '仅使用当前工作区。',
        dangerousElements: [],
      },
      goal: {
        goalText: '报告工作结果',
        taskGoalType: 'work',
        goalAssertions: [],
        authorizations: [],
      },
      skill: { sections: [] },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      observation: { frame: null, anchors: [], ocr: [], assertions: [], capturedAt: AT },
      trajectory: { steps: [], summaries: [] },
      history: EMPTY_HISTORY_LAYER,
    },
    tools,
  };
}

function options(signal = new AbortController().signal): CallOptions {
  return { signal, timeoutMs: 2_000, parseRetries: 1, sessionId: 'cli-test' };
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sse(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
}

function chunk(res: ServerResponse, delta: Record<string, unknown>): void {
  res.write(
    `data: ${JSON.stringify({ id: 'fixture-completion', object: 'chat.completion.chunk', model: MODEL_ID, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
  );
}

function finish(res: ServerResponse, content?: string): void {
  if (content !== undefined) chunk(res, { content });
  res.write(
    `data: ${JSON.stringify({ id: 'fixture-completion', object: 'chat.completion.chunk', model: MODEL_ID, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 34, completion_tokens: 8, total_tokens: 42 } })}\n\n`,
  );
  res.end('data: [DONE]\n\n');
}

type RequestBody = {
  model: string;
  messages: { role: string; content: unknown }[];
  max_completion_tokens?: number;
  max_tokens?: number;
};

async function setup(
  t: TestContext,
  args: {
    catalog?: readonly Record<string, unknown>[] | null;
    post: (res: ServerResponse, index: number) => void | Promise<void>;
    selection?: 'auto' | 'pinned';
    key?: string | null;
  },
) {
  const root = await mkdtemp(path.join(tmpdir(), 'capy-linux-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests: RequestBody[] = [];
  const paths: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      paths.push(`${req.method} ${req.url}`);
      if (req.headers.authorization !== `Bearer ${FIXTURE_KEY}`) {
        json(res, 401, { error: { message: 'fixture unauthorized' } });
      } else if (req.method === 'GET' && req.url === '/private/v1/models') {
        if (args.catalog === null) json(res, 404, { error: { message: 'no directory' } });
        else json(res, 200, { data: args.catalog ?? [{ id: MODEL_ID }] });
      } else if (req.method === 'POST' && req.url === '/private/v1/chat/completions') {
        let body = '';
        for await (const part of req) body += part;
        requests.push(JSON.parse(body) as RequestBody);
        await args.post(res, requests.length);
      } else json(res, 404, { error: { message: 'wrong endpoint path' } });
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });
  const ready = Promise.withResolvers<void>();
  server.once('error', ready.reject);
  server.listen(0, '127.0.0.1', ready.resolve);
  await ready.promise;
  t.after(async () => {
    const stopped = Promise.withResolvers<void>();
    server.close((error) => (error === undefined ? stopped.resolve() : stopped.reject(error)));
    server.closeAllConnections();
    await stopped.promise;
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const authority = new ConfigAuthority(root, { vault: new MemoryCredentialVault() });
  const configView = await authority.save(0, {
    endpoint: {
      baseUrl: `http://127.0.0.1:${address.port}/private/v1`,
    },
    modelId: MODEL_ID,
    selection: args.selection ?? 'pinned',
    ...(args.key === null ? {} : { apiKey: args.key ?? FIXTURE_KEY }),
  });
  const config = await authority.snapshot(configView.rev);
  const lines: string[] = [];
  const ctx: ChatContext = {
    dataRoot: root,
    workspaceRoot: root,
    sessionId: 'cli-test',
    interactive: false,
    signal: new AbortController().signal,
    print: (line) => lines.push(line),
    confirm: async () => false,
  };
  return { root, ctx, config, requests, paths, lines };
}

async function accounting(root: string, requestId: string, agentId = 'main') {
  const ledger = await AttemptLedger.open({
    runDir: root,
    clock: { now: Date.now },
    runId: 'cli-run',
  });
  return {
    ledger,
    ref: { requestId, runId: 'cli-run', agentId },
    purpose: 'act',
    ceiling: { maxInputTokens: 4_000, maxOutputTokens: 1_000 },
  };
}

test('Linux decision preview receives only top-level reason text before the model reply is complete', {
  timeout: 4_000,
}, async (t) => {
  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const f = await setup(t, {
    async post(res) {
      sse(res);
      chunk(res, { reasoning_content: 'PRIVATE_REASONING' });
      chunk(res, { content: '{"kind":"done","expectedPost":[],"sideEffect":"readOnly","rea' });
      chunk(res, { content: 'son":"先读取资料。' });
      sent.resolve();
      await gate.promise;
      chunk(res, { content: '\\u001b[' });
      finish(res, '2J\\n再核对结果。"}');
    },
  });
  const runtime = await createModelRuntimeFromSnapshot(f.config);
  const choice = runtime.select(MODEL_ID, await runtime.list());
  const deltas: string[] = [];
  const chat = {
    stream: (text: string) => {
      deltas.push(text);
      seen.resolve();
    },
  };
  const port = new PiModelPort({
    chat,
    runtime,
    choice,
    frameBytes: async () => undefined,
    nextCallId: () => 'act-1',
  });
  let settled = false;
  const act = port.act(decision(), options()).finally(() => {
    settled = true;
  });
  void act.catch(() => undefined);
  await sent.promise;
  await Promise.race([seen.promise, act]);
  assert.equal(settled, false, 'preview was not available until after the complete response');
  assert.equal(deltas.join(''), '模型预览（未验证） · 先读取资料。');
  gate.resolve();
  const result = await act;
  assert.equal(deltas.join(''), '模型预览（未验证） · 先读取资料。 再核对结果。');
  assert.equal(result.action.reason, '先读取资料。\n再核对结果。');
  assert.equal(result.usage.costUsd, null);
  assert.equal(result.providerRequestId, 'fixture-completion');
  assert.equal(result.rawText, '');
  assert.deepEqual(f.paths, ['GET /private/v1/models', 'POST /private/v1/chat/completions']);
});

test('Linux transport accounts for an HTTP retry and a schema repair without exposing nested reason fields', async (t) => {
  const f = await setup(t, {
    post(res, index) {
      if (index === 1) {
        res.setHeader('Retry-After', '0');
        json(res, 503, { error: { message: FIXTURE_KEY } });
        return;
      }
      sse(res);
      const { reason, ...done } = FINISH;
      finish(
        res,
        index === 2
          ? '{"kind":"done","unexpected":{"reason":"nested payload"}}'
          : JSON.stringify({ reason, ...done }),
      );
    },
  });
  const preview: string[] = [];
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [],
    stream: (delta: string) => preview.push(delta),
    frameBytes: async () => undefined,
  });
  const call = await accounting(f.root, 'model-retries');
  const out = await port.act(decision(), { ...options(), accounting: call });
  const attempts = await call.ledger.listAttempts();
  assert.deepEqual(
    attempts.map((attempt) => attempt.outcome?.status),
    ['request_failed', 'parse_failed', 'ok'],
  );
  assert.equal(attempts[0]?.outcome?.usage, null);
  assert.equal(attempts[1]?.outcome?.usage?.outputTokens, 8);
  assert.equal(out.attemptId, attempts[2]?.attemptId);
  assert.equal(f.requests.length, 3);
  assert.equal(preview.join(''), `模型预览（未验证） · ${FINISH.reason}`);
});

test('only allowed action shapes and the active agent reach the model; root images never reach workers', async (t) => {
  const f = await setup(t, {
    catalog: [{ id: MODEL_ID, image_input: true, context_window: 64_000 }],
    post(res) {
      sse(res);
      finish(res, JSON.stringify(FINISH));
    },
  });
  const attached = path.join(f.root, 'image.png');
  await writeFile(attached, PNG);
  const frame = {
    relPath: 'frames/run/lease/recent.png',
    sha256: createHash('sha256').update(PNG).digest('hex'),
    width: 1,
    height: 1,
    capturedAt: AT,
    kind: 'full' as const,
    space: 'screenshot' as const,
  };
  const previews: string[] = [];
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [attached],
    stream: (delta: string) => previews.push(delta),
    frameBytes: async (ref) => {
      assert.equal(ref.relPath, frame.relPath);
      return PNG;
    },
  });
  const root = decision(['spawnAgent', 'discoverTargets', 'acquireWindow', 'observe', 'done']);
  root.package.observation.frame = frame;
  const rootResult = await port.act(root, options());
  assert.equal(rootResult.usage.imageCount, 2);
  assert.ok((rootResult.estimate?.rawInputTokens ?? 0) > 2 * estimateImageTokens(1, 1));
  const rootContent = f.requests[0]?.messages.find((message) => message.role === 'user')?.content;
  assert.ok(Array.isArray(rootContent));
  assert.deepEqual(
    rootContent.slice(1).map((part) => part.image_url.url),
    [`data:image/png;base64,${PNG_DATA}`, `data:image/png;base64,${PNG_DATA}`],
  );
  const rootPrompt = f.requests[0]?.messages.find((message) => message.role === 'system')?.content;
  assert.equal(typeof rootPrompt, 'string');
  assert.match(rootPrompt as string, /spawnAgent[^\n]*role[^\n]*workspaceRoots,tools,effects/u);
  assert.match(rootPrompt as string, /acquireWindow[\s\S]*targetId/u);
  assert.doesNotMatch(rootPrompt as string, /shell|osClick|applyPatch/u);
  assert.doesNotMatch(rootPrompt as string, /limits:|maxSteps|maxDurationMs|maxTokens/u);
  assert.doesNotMatch(String(rootContent[0]?.text), /## Budget|steps left|tokens left/u);
  const workerCall = await accounting(f.root, 'worker-request', 'worker-proof');
  const workerInput = decision(['readFile', 'done']);
  workerInput.package.observation.frame = frame;
  await port.act(workerInput, { ...options(), accounting: workerCall });
  const worker = f.requests[1]?.messages;
  const workerText = worker?.find((message) => message.role === 'user')?.content;
  assert.equal(typeof workerText, 'string');
  assert.match(String(workerText), /报告工作结果/u);
  assert.doesNotMatch(String(workerText), /## Budget|steps left|tokens left/u);
  const workerPrompt = String(worker?.find((message) => message.role === 'system')?.content);
  assert.match(workerPrompt, /worker-proof/u);
  assert.match(workerPrompt, /readFile/u);
  assert.doesNotMatch(workerPrompt, /spawnAgent|observe|acquireWindow/u);
  assert.match(previews.join(''), /子代理 worker-proof/u);
});

test('network and parse retries retain explicit attachments when observation expires during reservation', async (t) => {
  const observedData =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const observed = Buffer.from(observedData, 'base64');
  const frame = {
    relPath: 'current.png',
    sha256: createHash('sha256').update(observed).digest('hex'),
    width: 1,
    height: 1,
    capturedAt: AT,
    kind: 'full' as const,
    space: 'screenshot' as const,
  };
  for (const expiresOnReservation of [2, 3]) {
    await t.test(expiresOnReservation === 2 ? 'network retry' : 'parse repair', async (t) => {
      let authorized = true;
      const f = await setup(t, {
        catalog: [{ id: MODEL_ID, image_input: true }],
        post(res, index) {
          if (index === 1) {
            res.setHeader('Retry-After', '0');
            json(res, 503, { error: { message: 'temporary' } });
            return;
          }
          sse(res);
          finish(res, JSON.stringify(index === 2 ? { ...FINISH, sideEffect: 123 } : FINISH));
        },
      });
      const input = decision();
      input.package.observation.frame = frame;
      const attached = path.join(f.root, 'explicit.png');
      await writeFile(attached, PNG);
      const port = await createChatModel({
        ctx: f.ctx,
        config: f.config,
        images: [attached],
        stream() {},
        frameBytes: async () => (authorized ? observed : undefined),
      });
      const call = await accounting(f.root, 'retry-frame');
      let reservations = 0;
      const result = await port.act(input, {
        ...options(),
        accounting: {
          ...call,
          ledger: {
            async reserve(ref, ceiling) {
              const attemptId = await call.ledger.reserve(ref, ceiling);
              if (++reservations === expiresOnReservation) authorized = false;
              return attemptId;
            },
            settle: (id, outcome) => call.ledger.settle(id, outcome),
          },
        },
      });
      assert.equal(result.action.kind, 'done');
      assert.equal(result.usage.imageCount, 1);
      assert.deepEqual(
        (await call.ledger.listAttempts()).map((attempt) => attempt.outcome?.status),
        ['request_failed', 'parse_failed', 'ok'],
      );
      const attachmentUrl = `data:image/png;base64,${PNG_DATA}`;
      const frameUrl = `data:image/png;base64,${observedData}`;
      const images = f.requests.map((request) => {
        const content = request.messages.find((message) => message.role === 'user')?.content;
        assert.ok(Array.isArray(content));
        return content.slice(1).map((part) => part.image_url.url);
      });
      assert.deepEqual(images, [
        [attachmentUrl, frameUrl],
        expiresOnReservation === 2 ? [attachmentUrl] : [attachmentUrl, frameUrl],
        [attachmentUrl],
      ]);
    });
  }
});

test('both model request modes omit a frame that expires while the provider resolves credentials', async (t) => {
  for (const { name, chat, cache } of [
    { name: 'GUI', chat: false, cache: false },
    { name: 'GUI with cache control', chat: false, cache: true },
    { name: 'streaming chat', chat: true, cache: false },
  ]) {
    await t.test(name, async (t) => {
      const f = await setup(t, {
        catalog: [{ id: MODEL_ID, image_input: true, cache_control: cache }],
        post(res) {
          sse(res);
          finish(res, JSON.stringify(FINISH));
        },
      });
      let expireDuringAuth = false;
      let current = true;
      const runtime = await createModelRuntimeFromSnapshot({
        ...f.config,
        async resolveApiKey() {
          const key = await f.config.resolveApiKey();
          if (expireDuringAuth) current = false;
          return key;
        },
      });
      const choice = runtime.select(MODEL_ID, await runtime.list());
      const port = new PiModelPort({
        runtime,
        choice,
        leaseBoundFrames: true,
        frameBytes: async () => (current ? PNG : undefined),
        nextCallId: () => 'frame-auth',
        ...(chat ? { chat: { stream() {} } } : {}),
      });
      const input = decision();
      input.package.observation.frame = {
        relPath: 'current.png',
        sha256: createHash('sha256').update(PNG).digest('hex'),
        width: 1,
        height: 1,
        capturedAt: AT,
        kind: 'full',
        space: 'screenshot',
      };
      const call = await accounting(f.root, 'frame-auth');
      const live = await port.act(input, { ...options(), accounting: call });
      expireDuringAuth = true;
      const expired = await port.act(input, { ...options(), accounting: call });
      const [liveRequest, expiredRequest] = f.requests;
      const liveContent = liveRequest?.messages.at(-1)?.content;
      assert.ok(Array.isArray(liveContent));
      assert.deepEqual(liveContent[1], {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${PNG_DATA}` },
      });
      assert.deepEqual(
        expiredRequest?.messages.at(-1)?.content,
        cache
          ? [{ type: 'text', text: liveContent[0]?.text, cache_control: { type: 'ephemeral' } }]
          : liveContent[0]?.text,
      );
      assert.equal(
        (live.estimate?.rawInputTokens ?? 0) - (expired.estimate?.rawInputTokens ?? 0),
        255,
      );
      if (chat) assert.equal(expired.usage.imageCount, 0);
      assert.equal((await call.ledger.snapshot()).tokensUsed, 84);
      assert.deepEqual(
        (await call.ledger.listAttempts()).map((a) => a.outcome?.status),
        ['ok', 'ok'],
      );
    });
  }
});

test('a valid action outside the toolset fails once and does not preview the rejected reason', async (t) => {
  const refusedWrite = {
    reason: '这项写入已经完成。',
    kind: 'writeFile',
    sideEffect: 'reversible',
    path: 'not-authorized.txt',
    content: 'rejected-parameter',
    expectedPost: [],
  };
  for (const rejected of [refusedWrite, { ...FINISH, reason: '这轮已经结束。' }]) {
    await t.test(rejected.kind, async (t) => {
      const fallback =
        rejected.kind === 'done'
          ? { kind: 'readFile', path: 'fixture.txt', sideEffect: 'readOnly', reason: '准备读取。' }
          : FINISH;
      const f = await setup(t, {
        post(res, index) {
          sse(res);
          finish(res, JSON.stringify(index === 1 ? rejected : fallback));
        },
      });
      const preview: string[] = [];
      const port = await createChatModel({
        ctx: f.ctx,
        config: f.config,
        images: [],
        stream: (delta) => preview.push(delta),
        frameBytes: async () => undefined,
      });
      const call = await accounting(f.root, 'scope-violation');
      const tools: DecisionInput['tools'] =
        rejected.kind === 'done' ? ['readFile'] : ['readFile', 'done'];
      await assert.rejects(
        port.act(decision(tools), { ...options(), accounting: call }),
        (error: unknown) => {
          assert.ok(error instanceof CapyAgentError);
          assert.equal(error.code, ERROR.MODEL_TOOL_NOT_ALLOWED);
          assert.equal(error.retryable, false);
          assert.equal(error.cause, undefined);
          assert.doesNotMatch(error.message, /not-authorized\.txt|rejected-parameter|已经/u);
          return true;
        },
      );
      assert.equal(f.requests.length, 1);
      assert.deepEqual(preview, []);
      const attempts = await call.ledger.listAttempts();
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.outcome?.status, 'request_failed');
      assert.equal(attempts[0]?.outcome?.usage?.outputTokens, 8);
    });
  }
});

test('a reflected request secret or image cannot enter preview, answer, or attempt metadata', async (t) => {
  const f = await setup(t, {
    catalog: [{ id: MODEL_ID, image_input: true }],
    post(res) {
      sse(res);
      chunk(res, {
        content: '{"kind":"done","expectedPost":[],"sideEffect":"readOnly","reason":"',
      });
      chunk(res, { content: `可保存的答案。${FIXTURE_KEY.slice(0, 8)}` });
      chunk(res, { content: `${FIXTURE_KEY.slice(8)}。${PNG_DATA}。"}` });
      res.end(
        `data: ${JSON.stringify({ id: FIXTURE_KEY, choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    },
  });
  const file = path.join(f.root, 'explicit.png');
  await writeFile(file, PNG);
  const deltas: string[] = [];
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [file],
    stream: (delta) => deltas.push(delta),
    frameBytes: async () => undefined,
  });
  const call = await accounting(f.root, 'echo');
  const result = await port.act(decision(), { ...options(), accounting: call });
  const attempts = await call.ledger.listAttempts();
  assert.match(result.action.reason, /可保存的答案/u);
  const exposed = JSON.stringify([deltas, result, attempts]);
  assert.equal(exposed.includes(FIXTURE_KEY), false);
  assert.equal(exposed.includes(PNG_DATA), false);
  assert.equal(result.usage.inputTokens, null);
  assert.equal(result.usage.costUsd, null);
  assert.equal(attempts[0]?.outcome?.usage, null);
});

test('a reflected credential in parameters is rejected instead of passed to an allowed tool', async (t) => {
  const f = await setup(t, {
    post(res, index) {
      sse(res);
      finish(
        res,
        JSON.stringify(
          index === 1 ? { ...FINISH, kind: 'shell', command: `echo ${FIXTURE_KEY}` } : FINISH,
        ),
      );
    },
  });
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [],
    stream() {},
    frameBytes: async () => undefined,
  });
  const result = await port.act(decision(['shell', 'done']), options());
  assert.equal(result.action.kind, 'done');
  assert.equal(f.requests.length, 2);
});

test('oversized explicit attachments never reach the endpoint and do not consume worker capacity', async (t) => {
  const f = await setup(t, {
    catalog: [{ id: MODEL_ID, image_input: true, context_window: 4_096, max_output_tokens: 3_200 }],
    post(res) {
      sse(res);
      finish(res, JSON.stringify(FINISH));
    },
  });
  const image = path.join(f.root, 'tiny.png');
  await writeFile(image, PNG);
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [image, image, image, image],
    stream() {},
    frameBytes: async () => undefined,
  });
  assert.equal(port.explicitImageTokens, 1_020);
  assert.equal(port.profile.capabilities.contextWindowTokens, 4_096);
  const rootCall = await accounting(f.root, 'oversized-images');
  await assert.rejects(
    port.act(decision(), { ...options(), accounting: rootCall }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED &&
      error.detail === 'context_window_exceeded',
  );
  assert.equal(f.requests.length, 0);
  assert.deepEqual(await rootCall.ledger.listAttempts(), []);

  const workerCall = await accounting(f.root, 'worker-after-images', 'worker-proof');
  const result = await port.act(decision(), { ...options(), accounting: workerCall });
  assert.equal(result.action.kind, 'done');
  assert.equal(f.requests.length, 1);
  const request = f.requests[0];
  assert.equal(
    typeof request?.messages.find((message) => message.role === 'user')?.content,
    'string',
  );
  assert.equal(request?.max_completion_tokens ?? request?.max_tokens, 3_200);
});

test('an explicit image on a text-only model is rejected before a paid completion', async (t) => {
  const f = await setup(t, {
    catalog: [{ id: MODEL_ID, image_input: false }],
    post(res) {
      sse(res);
      finish(res, JSON.stringify(FINISH));
    },
  });
  const image = path.join(f.root, 'tiny.png');
  await writeFile(image, PNG);
  await assert.rejects(
    () =>
      createChatModel({
        ctx: f.ctx,
        config: f.config,
        images: [image],
        stream() {},
        frameBytes: async () => undefined,
      }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED &&
      /图片/u.test(error.message),
  );
  assert.equal(f.requests.length, 0);
});

test('invalid and oversized local image files are not sent', async (t) => {
  const f = await setup(t, {
    catalog: [{ id: MODEL_ID, image_input: true }],
    post(res) {
      sse(res);
      finish(res, JSON.stringify(FINISH));
    },
  });
  const wrong = path.join(f.root, 'wrong.png');
  await writeFile(wrong, 'not an image');
  const huge = path.join(f.root, 'huge.png');
  await writeFile(huge, PNG);
  await truncate(huge, 100_000_000);
  for (const [image, message] of [
    [wrong, /格式/u],
    [huge, /大小|上限/u],
  ] as const) {
    await assert.rejects(
      () =>
        createChatModel({
          ctx: f.ctx,
          config: f.config,
          images: [image],
          stream() {},
          frameBytes: async () => undefined,
        }),
      message,
    );
  }
  assert.equal(f.requests.length, 0);
});

test('missing credentials do not trigger discovery; only a pinned model may run without a model directory', async (t) => {
  for (const selection of ['auto', 'pinned'] as const) {
    const f = await setup(t, {
      selection,
      catalog: null,
      post(res) {
        sse(res);
        finish(res, JSON.stringify(FINISH));
      },
    });
    const prepare = () =>
      createChatModel({
        ctx: f.ctx,
        config: f.config,
        images: [],
        stream() {},
        frameBytes: async () => undefined,
      });
    if (selection === 'auto') {
      await assert.rejects(prepare, /模型列表/u);
      assert.deepEqual(f.paths, ['GET /private/v1/models']);
    } else {
      const out = await (await prepare()).act(decision(), options());
      assert.equal(out.action.reason, FINISH.reason);
      assert.equal(f.requests[0]?.model, MODEL_ID);
    }
  }
  const f = await setup(t, {
    key: null,
    post(res) {
      sse(res);
      finish(res, JSON.stringify(FINISH));
    },
  });
  await assert.rejects(
    () =>
      createChatModel({
        ctx: f.ctx,
        config: f.config,
        images: [],
        stream() {},
        frameBytes: async () => undefined,
      }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.MODEL_AUTH_FAILED &&
      error.detail === 'credential_missing',
  );
  assert.deepEqual(f.paths, []);
});

test('a non-streaming loopback reply bypasses the global proxy without fabricating deltas', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 407 }));
  const f = await setup(t, {
    post(res) {
      json(res, 200, {
        id: 'nonstream',
        object: 'chat.completion',
        model: MODEL_ID,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: JSON.stringify(FINISH),
              reasoning_content: 'private',
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      });
    },
  });
  const deltas: string[] = [];
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [],
    stream: (delta: string) => deltas.push(delta),
    frameBytes: async () => undefined,
  });
  const result = await port.act(decision(), options());
  assert.equal(result.action.reason, FINISH.reason);
  assert.equal(result.usage.outputTokens, 10);
  assert.deepEqual(deltas, []);
  assert.equal(f.requests.length, 1);
});

test('context overflow is distinguishable from provider rejection without disclosing error text', async (t) => {
  for (const status of [400, 401]) {
    const f = await setup(t, {
      post(res) {
        json(res, status, {
          error: {
            code: status === 400 ? 'context_length_exceeded' : 'invalid_api_key',
            message: FIXTURE_KEY,
          },
        });
      },
    });
    const port = await createChatModel({
      ctx: f.ctx,
      config: f.config,
      images: [],
      stream() {},
      frameBytes: async () => undefined,
    });
    await assert.rejects(
      port.act(decision(), options()),
      (error: unknown) =>
        error instanceof CapyAgentError &&
        error.detail === (status === 400 ? 'context_length_exceeded' : 'credential_rejected') &&
        !error.message.includes(FIXTURE_KEY),
    );
    assert.equal(f.requests.length, 1);
  }
});

test('cancellation closes the streaming HTTP request and does not retry', {
  timeout: 4_000,
}, async (t) => {
  const first = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const f = await setup(t, {
    post(res) {
      sse(res);
      res.on('close', closed.resolve);
      chunk(res, { content: '{"reason":"正在读取。' });
      first.resolve();
    },
  });
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [],
    stream() {},
    frameBytes: async () => undefined,
  });
  const ctrl = new AbortController();
  const call = await accounting(f.root, 'cancel');
  const pending = port.act(decision(), { ...options(ctrl.signal), accounting: call });
  void pending.catch(() => undefined);
  await first.promise;
  ctrl.abort();
  await assert.rejects(pending, /中断|abort/u);
  await closed.promise;
  assert.equal(f.requests.length, 1);
  assert.deepEqual(
    (await call.ledger.listAttempts()).map((attempt) => attempt.outcome?.status),
    ['aborted'],
  );
});

test('a caller deadline closes streaming chat and settles as a timeout, not a user abort', {
  timeout: 4_000,
}, async (t) => {
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const f = await setup(t, {
    post(res) {
      sse(res);
      res.once('close', closed.resolve);
      chunk(res, { content: '{"reason":"进行中。' });
      started.resolve();
    },
  });
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [],
    stream() {},
    frameBytes: async () => undefined,
  });
  const controller = new AbortController();
  const deadline = new CapyAgentError(ERROR.MODEL_TIMEOUT, 'decision deadline exceeded');
  const call = await accounting(f.root, 'caller-deadline');
  const pending = port.act(decision(), { ...options(controller.signal), accounting: call });
  void pending.catch(() => undefined);
  await started.promise;
  controller.abort(deadline);
  await assert.rejects(pending, (error: unknown) => error === deadline);
  await closed.promise;
  assert.equal(f.requests.length, 1);
  assert.deepEqual(
    (await call.ledger.listAttempts()).map((attempt) => attempt.outcome?.status),
    ['timeout'],
  );
});

test('the completion timeout closes the HTTP request and settles as a timeout', {
  timeout: 4_000,
}, async (t) => {
  const closed = Promise.withResolvers<void>();
  const f = await setup(t, {
    post(res) {
      sse(res);
      res.once('close', closed.resolve);
      chunk(res, { content: '{"reason":"进行中。' });
    },
  });
  const port = await createChatModel({
    ctx: f.ctx,
    config: f.config,
    images: [],
    stream() {},
    frameBytes: async () => undefined,
  });
  const call = await accounting(f.root, 'timeout');
  await assert.rejects(
    port.act(decision(), { ...options(), accounting: call, timeoutMs: 500 }),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.MODEL_TIMEOUT,
  );
  await closed.promise;
  assert.equal(f.requests.length, 1);
  assert.deepEqual(
    (await call.ledger.listAttempts()).map((attempt) => attempt.outcome?.status),
    ['timeout'],
  );
});

test('model selection updates the next on-disk snapshot and does not accept malformed slash commands', async (t) => {
  const f = await setup(t, {
    key: null,
    post(res) {
      sse(res);
      finish(res, JSON.stringify(FINISH));
    },
  });
  const authority = new ConfigAuthority(f.root);
  assert.equal(await modelCommand(f.ctx, '/modelsx'), false);
  assert.equal(await modelCommand(f.ctx, '/model exact-v2'), true);
  assert.equal((await authority.read()).modelId, 'exact-v2');
  assert.equal((await authority.read()).selection, 'pinned');
  await modelCommand(f.ctx, '/model auto extra');
  assert.equal((await authority.read()).selection, 'pinned');
  assert.equal(await modelCommand(f.ctx, '/model auto'), true);
  const current = await authority.read();
  assert.equal(current.selection, 'auto');
  assert.ok(current.rev > f.config.rev);
});

test('/models lists the configured endpoint without calling completions', async (t) => {
  const f = await setup(t, {
    key: null,
    catalog: [
      { id: MODEL_ID },
      { id: 'other-vision', image_input: true },
      { id: `reflected-${FIXTURE_KEY}` },
    ],
    post(res) {
      sse(res);
      finish(res, JSON.stringify(FINISH));
    },
  });
  const bindings = {
    CAPYAGENT_SESSION_API_KEY: FIXTURE_KEY,
    CAPYAGENT_SESSION_BASE_URL: `${f.config.endpoint.baseUrl}/models`,
    CAPYAGENT_SESSION_ENDPOINT_ID: f.config.endpoint.id,
  };
  const previous = Object.keys(bindings).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, bindings);
  try {
    assert.equal(await modelCommand(f.ctx, '/models'), true);
    assert.match(f.lines.join('\n'), /fixture-model/u);
    assert.match(f.lines.join('\n'), /other-vision.*支持图片/u);
    assert.doesNotMatch(f.lines.join('\n'), new RegExp(FIXTURE_KEY));
    assert.deepEqual(f.paths, ['GET /private/v1/models']);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('chat reply in prose, fenced JSON, or missing boilerplate fields still ends as done/action', async (t) => {
  const cases: readonly { reply: string; kind: string; reason: string }[] = [
    {
      reply: '你好！我是 CapyAgent，今天想让我做什么？',
      kind: 'done',
      reason: '你好！我是 CapyAgent，今天想让我做什么？',
    },
    {
      reply: '```json\n{"kind":"done","answer":"围栏里的答复。"}\n```',
      kind: 'done',
      reason: '围栏里的答复。',
    },
    {
      reply: '好的，我来查。{"kind":"shell","command":"printf hi"}',
      kind: 'shell',
      reason: '执行 shell 命令',
    },
    {
      reply: '{"action":"shell","args":{"cmd":"printf hi"},"thought":"先查一下"}',
      kind: 'shell',
      reason: '执行 shell 命令',
    },
    {
      reply: '参数示例 {"x":540} 实际动作 {"tool":"shell","command":"printf hi","note":"ok"}',
      kind: 'shell',
      reason: '执行 shell 命令',
    },
  ];
  for (const item of cases) {
    await t.test(item.kind + item.reason, async (t) => {
      const f = await setup(t, {
        post(res) {
          sse(res);
          finish(res, item.reply);
        },
      });
      const port = await createChatModel({
        ctx: f.ctx,
        config: f.config,
        images: [],
        stream() {},
        frameBytes: async () => undefined,
      });
      const out = await port.act(decision(['shell', 'done']), options());
      assert.equal(out.action.kind, item.kind);
      assert.equal(out.action.reason, item.reason);
      assert.equal(f.requests.length, 1);
    });
  }
});
