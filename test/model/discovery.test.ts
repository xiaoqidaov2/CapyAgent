import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { MemoryCredentialVault } from '../../src/app/credential-vault.js';
import type { DecisionInput } from '../../src/contracts/model.js';
import {
  CredentialStage,
  checkDiscoveryBaseUrl,
  DISCOVERY_MAX_RESPONSE_BYTES,
  DISCOVERY_REQUEST_TIMEOUT_MS,
  discoverModels,
  discoverWithApiKey,
  type ModelChoiceView,
  type ModelPricingFact,
  probeModel,
  recommendModel,
  reportedFact,
  stageSnapshotCredential,
  unknownFact,
} from '../../src/model/discovery.js';
import { PiModelPort } from '../../src/model/port.js';
import { createModelRuntimeFromSnapshot } from '../../src/model/runtime.js';

/**
 * T05 real endpoint discovery:
 *  - base path preservation, HTTPS/loopback HTTP and redaction
 *  - one GET {base}/models request, exact-case dedupe, deterministic failures
 *  - RF1 stale isolation (address/key/sender/revision + in-flight responses)
 *  - capability facts without vendor template fallbacks, auto/pinned selection
 *  - minimal probe verification and discovery.json evidence
 */

type CapturedRequest = {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly requestId: string | undefined;
  readonly body: string;
};

type Stub = {
  readonly baseUrl: string;
  readonly requests: CapturedRequest[];
  close(): Promise<void>;
};

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  server.closeAllConnections();
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  return promise;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<Stub> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        requestId:
          typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined,
        body,
      });
      handler(req, res, body);
    });
  });
  const { promise, resolve } = Promise.withResolvers<Stub>();
  server.listen(0, '127.0.0.1', () => {
    const address = server.address() as AddressInfo;
    resolve({
      baseUrl: `http://127.0.0.1:${address.port}`,
      requests,
      close: () => closeServer(server),
    });
  });
  return promise;
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

function sseChat(res: ServerResponse, reply: string): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'stub',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  res.write(chunk({ role: 'assistant', content: '' }, null));
  res.write(chunk({ content: reply }, null));
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'stub',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function probeJson(res: ServerResponse, content = '{"ok":true}'): void {
  json(res, 200, {
    id: 'chatcmpl-probe',
    object: 'chat.completion',
    model: 'stub',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
  });
}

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
        capturedAt: '2026-12-10T00:00:00.000Z',
      },
      trajectory: { steps: [], summaries: [] },
      history: { turns: [], tokens: 0, compressed: false, droppedTurns: 0 },
    },
    tools: ['done'],
  };
}

function viewWith(
  id: string,
  facts: Partial<{
    contextWindow: number | null;
    maxOutputTokens: number | null;
    imageInput: boolean | null;
    tools: boolean | null;
    pricing: ModelPricingFact | null;
    verified: boolean;
  }> = {},
): ModelChoiceView {
  return {
    id,
    name: id,
    contextWindow:
      facts.contextWindow === undefined ? unknownFact() : reportedFact(facts.contextWindow),
    maxOutputTokens:
      facts.maxOutputTokens === undefined ? unknownFact() : reportedFact(facts.maxOutputTokens),
    imageInput: facts.imageInput === undefined ? unknownFact() : reportedFact(facts.imageInput),
    tools: facts.tools === undefined ? unknownFact() : reportedFact(facts.tools),
    pricing: facts.pricing === undefined ? unknownFact() : reportedFact(facts.pricing),
    cache: unknownFact(),
    status: facts.verified === true ? 'verified' : 'candidate',
  };
}

/* ------------------------------------------------- base path and policy */

test('pasted model and chat URLs share one base, and only loopback may use HTTP', () => {
  const custom = checkDiscoveryBaseUrl('https://Example.COM:443/custom/v1/');
  assert.ok(custom.ok);
  assert.equal(custom.normalized, 'https://example.com/custom/v1');
  assert.equal(custom.path, '/custom/v1/models');
  assert.equal(custom.modelsUrl, 'https://example.com/custom/v1/models');
  assert.equal(custom.chatUrl, 'https://example.com/custom/v1/chat/completions');

  const root = checkDiscoveryBaseUrl('https://api.example.com/');
  assert.ok(root.ok);
  assert.equal(root.normalized, 'https://api.example.com');
  assert.equal(root.modelsUrl, 'https://api.example.com/models');

  const alreadyModels = checkDiscoveryBaseUrl('https://example.com/custom/v1/models/');
  assert.ok(alreadyModels.ok);
  assert.deepEqual(alreadyModels, custom);
  assert.deepEqual(
    checkDiscoveryBaseUrl('https://example.com/custom/v1/chat/completions/'),
    custom,
  );

  const loopback = checkDiscoveryBaseUrl('http://127.0.0.1:3425/v1/models');
  assert.ok(loopback.ok);
  assert.equal(loopback.normalized, 'http://127.0.0.1:3425/v1');
  assert.equal(loopback.path, '/v1/models');
  assert.equal(loopback.modelsUrl, 'http://127.0.0.1:3425/v1/models');
  assert.equal(loopback.chatUrl, 'http://127.0.0.1:3425/v1/chat/completions');
  assert.ok(checkDiscoveryBaseUrl('http://localhost:3425/v1').ok);
  assert.ok(checkDiscoveryBaseUrl('http://[::1]:3425/v1').ok);
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    const secure = checkDiscoveryBaseUrl(`https://${host}:3425/v1/models/`);
    assert.ok(secure.ok);
    assert.equal(secure.normalized, `https://${host}:3425/v1`);
    assert.equal(secure.chatUrl, `https://${host}:3425/v1/chat/completions`);
  }

  for (const remote of ['http://example.com/v1', 'http://localhost.example.com/v1']) {
    const plainHttp = checkDiscoveryBaseUrl(remote);
    assert.ok(!plainHttp.ok);
    assert.equal(plainHttp.code, 'https_required');
  }

  for (const bad of [
    'https://user:pass@example.com/v1',
    'https://example.com/v1?key=1',
    'https://example.com/v1#frag',
    'not a url',
  ]) {
    const checked = checkDiscoveryBaseUrl(bad);
    assert.equal(checked.ok, false);
    if (!checked.ok) assert.equal(checked.code, 'invalid_base_url');
  }
});

/* ------------------------------------------------ customPrefixAndOverride */

test('customPrefixAndOverride: GET /custom/v1/models, one auth, exact-case dedupe, chosen vision-b', async () => {
  const stub = await startServer((req, res) => {
    if (req.method === 'GET' && req.url === '/custom/v1/models') {
      json(res, 200, {
        object: 'list',
        data: [
          {
            id: 'text-a',
            name: 'Text A',
            context_window: 128_000,
            max_output_tokens: 8192,
            capabilities: { vision: false, tools: true },
            pricing: { input: 1, output: 2 },
          },
          {
            id: 'vision-b',
            name: 'Vision B',
            context_window: 128_000,
            max_output_tokens: 8192,
            capabilities: { vision: true, tools: true },
            pricing: { input: 2, output: 4 },
          },
          {
            id: 'vision-b',
            name: 'Duplicate B',
            capabilities: { vision: true, tools: true },
          },
          {
            id: 'Vision-C',
            name: 'Mixed Case C',
            capabilities: { vision: false, tools: true },
          },
          { id: 'echo-sk-custom-secret', name: 'Ignored' },
          { id: 'echoed-name', name: 'Model sk-custom-secret' },
        ],
      });
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  const root = await mkdtemp(path.join(tmpdir(), 't05-custom-'));
  try {
    const stage = new CredentialStage();
    const credentialId = stage.stage({
      apiKey: 'sk-custom-secret',
      baseUrl: `${stub.baseUrl}/custom/v1/chat/completions/`,
      endpointId: 'custom',
      senderId: 'win-1',
      revision: 7,
    });
    const recordPath = path.join(root, 'discovery.json');
    const discovery = await discoverModels(
      {
        baseUrl: `${stub.baseUrl}/custom/v1/models`,
        endpointId: 'custom',
        credentialId,
        revision: 7,
        senderId: 'win-1',
        stage,
        recordPath,
      },
      new AbortController().signal,
    );
    assert.equal(discovery.status, 'ok');
    assert.equal(discovery.revision, 7);
    assert.equal(discovery.recommendedId, 'vision-b');
    assert.equal(discovery.path, '/custom/v1/models');
    assert.equal(discovery.catalogReadable, true);
    assert.equal(discovery.models.length, 3);
    assert.deepEqual(
      discovery.models.map((model) => model.id),
      ['text-a', 'vision-b', 'Vision-C'],
    );
    const vision = discovery.models.find((model) => model.id === 'vision-b');
    assert.ok(vision !== undefined);
    assert.equal(vision.contextWindow.value, 128_000);
    assert.equal(vision.contextWindow.source, 'reported');
    assert.equal(vision.imageInput.value, true);
    assert.equal(vision.tools.value, true);
    assert.equal(vision.pricing.value?.inputPerMTok, 2);
    assert.equal(vision.cache.value, null);
    assert.equal(vision.cache.source, 'unknown');
    assert.ok(discovery.reasons.some((reason) => reason.includes('excluded:text-a')));
    assert.equal(JSON.stringify(discovery).includes('sk-custom-secret'), false);

    const listRequests = stub.requests.filter((request) => request.method === 'GET');
    assert.equal(listRequests.length, 1);
    assert.equal(listRequests[0]?.url, '/custom/v1/models');
    assert.equal(listRequests[0]?.authorization, 'Bearer sk-custom-secret');
    assert.equal(listRequests[0]?.requestId, discovery.requestId);

    const record = JSON.parse(await readFile(recordPath, 'utf8')) as Record<string, unknown>;
    assert.equal(record.path, '/custom/v1/models');
    assert.equal(record.status, 'ok');
    assert.deepEqual(record.recommendedId, 'vision-b');
    assert.equal(record.requestId, discovery.requestId);
    assert.ok(Array.isArray(record.reasons));
    assert.equal(JSON.stringify(record).includes('sk-custom-secret'), false);
    assert.equal(JSON.stringify(record).includes('127.0.0.1'), false);
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('manual pinned text-a keeps the exact model id across real requests and restart (T03 integration)', async () => {
  const stub = await startServer((req, res, body) => {
    if (req.method === 'GET' && req.url === '/custom/v1/models') {
      json(res, 200, {
        data: [
          {
            id: 'text-a',
            context_window: 128_000,
            capabilities: { vision: false, tools: true },
          },
          {
            id: 'vision-b',
            context_window: 128_000,
            capabilities: { vision: true, tools: true },
          },
        ],
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/custom/v1/chat/completions') {
      const parsed = JSON.parse(body) as { model?: string };
      assert.equal(parsed.model, 'text-a');
      sseChat(res, '{"kind":"done","expectedPost":[],"sideEffect":"readOnly","reason":"ok"}');
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  const root = await mkdtemp(path.join(tmpdir(), 't05-pinned-'));
  try {
    const vault = new MemoryCredentialVault();
    const clock = { now: () => 1_767_000_000_000 };
    const authority = new ConfigAuthority(root, { vault, clock });
    const saved = await authority.save(0, {
      endpoint: { baseUrl: `${stub.baseUrl}/custom/v1/chat/completions/` },
      modelId: 'text-a',
      selection: 'pinned',
      apiKey: 'sk-pinned-secret',
    });
    assert.equal(saved.selection, 'pinned');
    const snapshot = await authority.snapshot(saved.rev);
    const runtime = await createModelRuntimeFromSnapshot(snapshot);
    const choices = await runtime.list();
    const choice = runtime.select('auto', choices);
    assert.equal(choice.id, 'text-a');
    const port = new PiModelPort({
      runtime,
      choice,
      frameBytes: async () => undefined,
      nextCallId: () => 'call-pinned-1',
    });
    const output = await port.act(decisionInput(), {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      parseRetries: 1,
    });
    assert.equal(output.action.kind, 'done');

    // Restart: a fresh authority/runtime reads the committed pinned selection.
    const reopened = new ConfigAuthority(root, { vault, clock });
    const reopenedView = await reopened.read();
    assert.equal(reopenedView.selection, 'pinned');
    assert.equal(reopenedView.modelId, 'text-a');
    const reopenedSnapshot = await reopened.snapshot(reopenedView.rev);
    const restarted = await createModelRuntimeFromSnapshot(reopenedSnapshot);
    const restartedChoices = await restarted.list();
    const restartedChoice = restarted.select('auto', restartedChoices);
    assert.equal(restartedChoice.id, 'text-a');
    const restartedPort = new PiModelPort({
      runtime: restarted,
      choice: restartedChoice,
      frameBytes: async () => undefined,
      nextCallId: () => 'call-pinned-2',
    });
    await restartedPort.act(decisionInput(), {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      parseRetries: 1,
    });
    const chatModels = stub.requests
      .filter((request) => request.method === 'POST')
      .map((request) => (JSON.parse(request.body) as { model?: string }).model);
    assert.deepEqual(chatModels, ['text-a', 'text-a']);
    assert.equal(
      stub.requests.some((request) => request.authorization === 'Bearer sk-pinned-secret'),
      true,
    );
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------ failedIsNotEmpty */

test('failedIsNotEmpty: each failure is deterministic and never an empty success', async () => {
  let mode: '401' | '403' | '404' | '429' | '503' | 'nonjson' | 'timeout' | 'empty' = '401';
  const stub = await startServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/models') {
      json(res, 404, { error: { message: 'not found' } });
      return;
    }
    if (mode === '401') return json(res, 401, { error: { message: 'bad key' } });
    if (mode === '403') return json(res, 403, { error: { message: 'forbidden' } });
    if (mode === '404') return json(res, 404, { error: { message: 'no list' } });
    if (mode === '429') return json(res, 429, { error: { message: 'slow down' } });
    if (mode === '503') return json(res, 503, { error: { message: 'unavailable' } });
    if (mode === 'nonjson') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('this is not json');
      return;
    }
    if (mode === 'timeout') {
      setTimeout(() => {
        if (!res.writableEnded) json(res, 200, { data: [{ id: 'late' }] });
      }, 120);
      return;
    }
    json(res, 200, { object: 'list', data: [] });
  });
  try {
    const stage = new CredentialStage();
    const run = async (next: typeof mode, timeoutMs?: number) => {
      mode = next;
      const credentialId = stage.stage({
        apiKey: 'sk-failure-secret',
        baseUrl: stub.baseUrl,
        endpointId: 'stub',
        senderId: 'win-failure',
        revision: 1,
      });
      return discoverModels(
        {
          baseUrl: stub.baseUrl,
          endpointId: 'stub',
          credentialId,
          revision: 1,
          senderId: 'win-failure',
          stage,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        new AbortController().signal,
      );
    };

    const unauthorized = await run('401');
    assert.equal(unauthorized.status, 'failed');
    assert.equal(unauthorized.errorCode, 'credential_rejected');
    assert.deepEqual(unauthorized.actions, ['change_key']);
    assert.deepEqual(unauthorized.models, []);

    const forbidden = await run('403');
    assert.equal(forbidden.status, 'failed');
    assert.equal(forbidden.errorCode, 'access_denied');
    assert.equal(forbidden.actions?.includes('change_key'), true);

    const missing = await run('404');
    assert.equal(missing.status, 'failed');
    assert.equal(missing.errorCode, 'models_not_supported');
    assert.match(missing.message ?? '', /精确模型 ID/);

    const limited = await run('429');
    assert.equal(limited.status, 'failed');
    assert.equal(limited.errorCode, 'rate_limited');
    assert.deepEqual(limited.actions, ['retry']);

    const server = await run('503');
    assert.equal(server.status, 'failed');
    assert.equal(server.errorCode, 'server_error');
    assert.equal(server.httpStatus, 503);

    const nonJson = await run('nonjson');
    assert.equal(nonJson.status, 'failed');
    assert.equal(nonJson.errorCode, 'invalid_response');

    const timedOut = await run('timeout', 25);
    assert.equal(timedOut.status, 'failed');
    assert.equal(timedOut.errorCode, 'timeout');
    assert.equal(timedOut.actions?.includes('retry'), true);

    const empty = await run('empty');
    assert.equal(empty.status, 'empty');
    assert.equal(empty.models.length, 0);
    assert.equal(empty.catalogReadable, true);
    assert.equal(empty.usable, false);
    for (const failure of [unauthorized, forbidden, missing, limited, server, nonJson, timedOut]) {
      assert.notEqual(failure.errorCode, undefined);
      assert.ok((failure.message ?? '').length > 0);
      assert.equal(JSON.stringify(failure).includes('sk-failure-secret'), false);
    }
  } finally {
    await stub.close();
  }
});

/* --------------------------------------------------- limits/urls/redirects */

test('limits: response size cap, invalid data[].id and redirects never forward credentials', async () => {
  assert.equal(DISCOVERY_MAX_RESPONSE_BYTES, 2 * 1024 * 1024);
  assert.equal(DISCOVERY_REQUEST_TIMEOUT_MS, 10_000);

  let mode: 'large' | 'badid' | 'redirect' = 'large';
  const redirected = await startServer((_req, res) => {
    json(res, 200, { data: [{ id: 'redirected-model' }] });
  });
  const stub = await startServer((_req, res) => {
    if (mode === 'large') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'x', pad: 'a'.repeat(5000) }] }));
      return;
    }
    if (mode === 'badid') {
      json(res, 200, { data: [{ id: 42 }, { id: '' }] });
      return;
    }
    res.writeHead(302, { location: `${redirected.baseUrl}/models` });
    res.end();
  });
  try {
    const stage = new CredentialStage();
    const discover = async (next: typeof mode) => {
      mode = next;
      const credentialId = stage.stage({
        apiKey: 'sk-limit-secret',
        baseUrl: stub.baseUrl,
        endpointId: 'stub',
        senderId: 'win-limit',
        revision: 1,
      });
      return discoverModels(
        {
          baseUrl: stub.baseUrl,
          endpointId: 'stub',
          credentialId,
          revision: 1,
          senderId: 'win-limit',
          maxResponseBytes: 1000,
          stage,
        },
        new AbortController().signal,
      );
    };

    const large = await discover('large');
    assert.equal(large.status, 'failed');
    assert.equal(large.errorCode, 'response_too_large');

    const badId = await discover('badid');
    assert.equal(badId.status, 'failed');
    assert.equal(badId.errorCode, 'invalid_response');

    const redirect = await discover('redirect');
    assert.equal(redirect.status, 'failed');
    assert.equal(redirect.errorCode, 'redirect_blocked');
    assert.equal(redirected.requests.length, 0);
    assert.equal(
      redirected.requests.some((request) => request.authorization !== undefined),
      false,
    );
  } finally {
    await stub.close();
    await redirected.close();
  }
});

/* -------------------------------------------------------- RF1 stale isolation */

test('RF1: same-origin new prefix and changed address/key never reuse the old handle or response', async () => {
  const slow = await startServer((req, res) => {
    if (req.method === 'GET' && req.url === '/a/v1/models') {
      setTimeout(() => {
        if (!res.writableEnded) json(res, 200, { data: [{ id: 'model-a' }] });
      }, 80);
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  const other = await startServer((_req, res) => {
    json(res, 200, { data: [{ id: 'model-b' }] });
  });
  try {
    const stage = new CredentialStage();
    const credentialA = stage.stage({
      apiKey: 'sk-key-a',
      baseUrl: `${slow.baseUrl}/a/v1`,
      endpointId: 'ep-a',
      senderId: 'win-rf1',
      revision: 1,
    });

    // Same origin, new prefix: credential must be re-verified/re-staged.
    const newPrefix = await discoverModels(
      {
        baseUrl: `${slow.baseUrl}/b/v1`,
        endpointId: 'ep-a',
        credentialId: credentialA,
        revision: 1,
        senderId: 'win-rf1',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(newPrefix.status, 'failed');
    assert.equal(newPrefix.errorCode, 'credential_scope_mismatch');
    assert.equal(slow.requests.length, 0);

    // Start A, then replace the handle with B (new address/key) before A arrives.
    const started = Promise.withResolvers<void>();
    const originalHandler = slow.requests;
    const inFlight = discoverModels(
      {
        baseUrl: `${slow.baseUrl}/a/v1`,
        endpointId: 'ep-a',
        credentialId: credentialA,
        revision: 1,
        senderId: 'win-rf1',
        stage,
      },
      new AbortController().signal,
    );
    // Wait until the slow GET was received before invalidating the old handle.
    for (let attempt = 0; attempt < 100 && originalHandler.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    started.resolve();
    await started.promise;
    const credentialB = stage.stage({
      apiKey: 'sk-key-b',
      baseUrl: `${other.baseUrl}/b/v1`,
      endpointId: 'ep-b',
      senderId: 'win-rf1',
      revision: 2,
    });
    const stale = await inFlight;
    assert.equal(stale.status, 'failed');
    assert.equal(stale.errorCode, 'credential_stale');
    assert.deepEqual(stale.models, []);
    assert.equal(stage.size, 1);
    assert.equal(
      slow.requests.some((request) => request.authorization === 'Bearer sk-key-a'),
      true,
    );
    assert.equal(
      other.requests.some((request) => request.authorization === 'Bearer sk-key-a'),
      false,
    );

    const fresh = await discoverModels(
      {
        baseUrl: `${other.baseUrl}/b/v1`,
        endpointId: 'ep-b',
        credentialId: credentialB,
        revision: 2,
        senderId: 'win-rf1',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(fresh.status, 'ok');
    assert.equal(fresh.recommendedId, 'model-b');
    assert.equal(
      other.requests.every((request) => request.authorization === 'Bearer sk-key-b'),
      true,
    );

    // Unmount clears the sender's handle; old revision/rollback clears older handles.
    stage.invalidateSender('win-rf1');
    assert.equal(stage.size, 0);
    const afterUnmount = await discoverModels(
      {
        baseUrl: `${other.baseUrl}/b/v1`,
        endpointId: 'ep-b',
        credentialId: credentialB,
        revision: 2,
        senderId: 'win-rf1',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(afterUnmount.status, 'failed');
    assert.equal(afterUnmount.errorCode, 'credential_missing');
    assert.equal(
      other.requests.some((request) => request.authorization === 'Bearer sk-key-a'),
      false,
    );

    const oldRevision = stage.stage({
      apiKey: 'sk-key-c',
      baseUrl: `${other.baseUrl}/b/v1`,
      endpointId: 'ep-b',
      senderId: 'win-rf1',
      revision: 4,
    });
    stage.invalidateBelowRevision(5);
    assert.equal(stage.size, 0);
    const staleRevision = await discoverModels(
      {
        baseUrl: `${other.baseUrl}/b/v1`,
        endpointId: 'ep-b',
        credentialId: oldRevision,
        revision: 4,
        senderId: 'win-rf1',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(staleRevision.status, 'failed');
    assert.equal(staleRevision.errorCode, 'credential_missing');
  } finally {
    await slow.close();
    await other.close();
  }
});

/* ----------------------------------------------------- capability facts/probe */

test('no vendor template fallback; unknown facts stay unknown and recommended wins by facts', async () => {
  const stub = await startServer((req, res) => {
    if (req.method === 'GET' && req.url === '/custom/v1/models') {
      json(res, 200, {
        data: [
          { id: 'deepseek-flash' },
          { id: 'b-model', context_window: 128_000 },
          {
            id: 'a-cheap',
            context_window: 64_000,
            capabilities: { vision: true, tools: true },
            pricing: { input: 0.1, output: 0.2 },
          },
        ],
      });
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  try {
    const stage = new CredentialStage();
    const credentialId = stage.stage({
      apiKey: 'sk-facts-secret',
      baseUrl: `${stub.baseUrl}/custom/v1`,
      endpointId: 'custom',
      senderId: 'win-facts',
      revision: 1,
    });
    const discovery = await discoverModels(
      {
        baseUrl: `${stub.baseUrl}/custom/v1`,
        endpointId: 'custom',
        credentialId,
        revision: 1,
        senderId: 'win-facts',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(discovery.status, 'ok');
    assert.equal(discovery.recommendedId, 'a-cheap');
    const deepseek = discovery.models.find((model) => model.id === 'deepseek-flash');
    assert.ok(deepseek !== undefined);
    assert.equal(deepseek.contextWindow.value, null);
    assert.equal(deepseek.contextWindow.source, 'unknown');
    assert.equal(deepseek.maxOutputTokens.value, null);
    assert.equal(deepseek.imageInput.value, null);
    assert.equal(deepseek.tools.value, null);
    assert.equal(deepseek.pricing.value, null);
    assert.equal(deepseek.cache.value, null);
    assert.equal(deepseek.status, 'candidate');
    assert.equal(JSON.stringify(deepseek).includes('1000000'), false);
    assert.equal(JSON.stringify(deepseek).includes('64000'), false);
  } finally {
    await stub.close();
  }
});

test('recommendation ordering excludes explicit unsupported, prefers verified/context/known cost/stable id', () => {
  const pricing = (input: number, output: number): ModelPricingFact => ({
    inputPerMTok: input,
    outputPerMTok: output,
    cacheReadPerMTok: null,
    cacheWritePerMTok: null,
    currency: 'USD',
  });
  const models = [
    viewWith('z-unknown'),
    viewWith('text-no-vision', { imageInput: false, tools: true, contextWindow: 128_000 }),
    viewWith('b-costly', {
      imageInput: true,
      tools: true,
      contextWindow: 64_000,
      pricing: pricing(5, 5),
    }),
    viewWith('a-cheap', {
      imageInput: true,
      tools: true,
      contextWindow: 64_000,
      pricing: pricing(1, 1),
    }),
    viewWith('verified', {
      imageInput: true,
      tools: true,
      contextWindow: 32_000,
      pricing: pricing(9, 9),
      verified: true,
    }),
  ];
  const result = recommendModel(models);
  assert.equal(result.recommendedId, 'verified');
  assert.ok(result.reasons.includes('verified_capabilities'));
  assert.ok(result.excluded.some((entry) => entry.id === 'text-no-vision'));

  const noVerified = recommendModel(models.filter((model) => model.id !== 'verified'));
  assert.equal(noVerified.recommendedId, 'a-cheap');
  const stable = recommendModel([viewWith('b'), viewWith('a')]);
  assert.equal(stable.recommendedId, 'a');
});

test('minimal probe verifies image/tools/reasoning with cost estimate and writes discovery.json', async () => {
  const stub = await startServer((req, res, body) => {
    if (req.method === 'GET' && req.url === '/custom/v1/models') {
      json(res, 200, {
        data: [
          {
            id: 'vision-b',
            context_window: 128_000,
            max_output_tokens: 8192,
            capabilities: { vision: true, tools: true },
            pricing: { input: 2, output: 4 },
          },
        ],
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/custom/v1/chat/completions') {
      assert.equal(req.headers.authorization, 'Bearer sk-probe-secret');
      const parsed = JSON.parse(body) as {
        model?: string;
        stream?: boolean;
        max_tokens?: number;
        tools?: unknown[];
        messages?: { content?: unknown }[];
      };
      assert.equal(parsed.model, 'vision-b');
      assert.equal(parsed.stream, false);
      assert.equal(parsed.max_tokens, 16);
      assert.equal(Array.isArray(parsed.tools), true);
      const content = parsed.messages?.[0]?.content;
      assert.equal(Array.isArray(content), true);
      assert.equal(JSON.stringify(content).includes('data:image/png;base64,'), true);
      probeJson(res);
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  const root = await mkdtemp(path.join(tmpdir(), 't05-probe-'));
  try {
    const stage = new CredentialStage();
    const credentialId = stage.stage({
      apiKey: 'sk-probe-secret',
      baseUrl: `${stub.baseUrl}/custom/v1`,
      endpointId: 'custom',
      senderId: 'win-probe',
      revision: 2,
    });
    const recordPath = path.join(root, 'discovery.json');
    const discovery = await discoverModels(
      {
        baseUrl: `${stub.baseUrl}/custom/v1`,
        endpointId: 'custom',
        credentialId,
        revision: 2,
        senderId: 'win-probe',
        probe: true,
        recordPath,
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(discovery.status, 'ok');
    assert.equal(discovery.catalogReadable, true);
    assert.equal(discovery.usable, true);
    assert.equal(discovery.requestedModelId, 'vision-b');
    assert.ok(discovery.probe !== undefined);
    assert.equal(discovery.probe.ok, true);
    assert.equal(discovery.probe.reasoning.value, true);
    assert.equal(discovery.probe.reasoning.source, 'measured');
    assert.equal(discovery.probe.imageInput.value, true);
    assert.equal(discovery.probe.tools.value, true);
    assert.equal(discovery.probe.httpStatus, 200);
    assert.equal(discovery.probe.usage?.inputTokens, 40);
    assert.equal(discovery.probe.costEstimate.costUsd !== null, true);
    const model = discovery.models.find((entry) => entry.id === 'vision-b');
    assert.equal(model?.status, 'verified');
    assert.equal(model?.verification?.ok, true);
    assert.equal(model?.imageInput.source, 'measured');

    const post = stub.requests.find((request) => request.method === 'POST');
    assert.ok(post !== undefined);
    assert.equal(post.requestId, discovery.probe.requestId);
    const get = stub.requests.find((request) => request.method === 'GET');
    assert.equal(get?.requestId, discovery.requestId);
    const record = JSON.parse(await readFile(recordPath, 'utf8')) as Record<string, unknown>;
    assert.equal(record.requestId, discovery.requestId);
    assert.equal(record.requestedModelId, 'vision-b');
    assert.equal(record.probeRequestId, discovery.probe.requestId);
    assert.equal(record.path, '/custom/v1/models');
    assert.ok((record.reasons as string[]).includes('probe_verified:vision-b'));
    assert.equal(JSON.stringify(record).includes('sk-probe-secret'), false);
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('malformed, empty or delisted catalogs cannot verify a pin that runtime selection would refuse', async () => {
  const catalogs = [{ unexpected: true }, { data: [] }, { data: [{ id: 'listed' }] }];
  const stub = await startServer((req, res) => {
    if (req.method === 'POST') probeJson(res);
    else json(res, 200, catalogs.shift());
  });
  try {
    for (const status of ['failed', 'empty', 'failed']) {
      const got = await discoverWithApiKey(
        {
          baseUrl: stub.baseUrl,
          endpointId: 'internal',
          revision: 1,
          probe: true,
          probeModelId: 'missing',
          apiKey: 'probe-test-only',
        },
        new AbortController().signal,
      );
      assert.equal(got.status, status);
      assert.notEqual(got.probe?.ok, true);
    }
    assert.deepEqual(
      stub.requests.map((r) => r.method),
      ['GET', 'GET', 'GET'],
    );
  } finally {
    await stub.close();
  }
});

test('manual exact ID probe works when the endpoint does not support /models', async () => {
  const stub = await startServer((req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      json(res, 404, { error: { message: 'no list endpoint' } });
      return;
    }
    if (req.method === 'POST' && req.url === '/chat/completions') {
      probeJson(res);
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  try {
    const stage = new CredentialStage();
    const credentialId = stage.stage({
      apiKey: 'sk-manual-secret',
      baseUrl: stub.baseUrl,
      endpointId: 'manual',
      senderId: 'win-manual',
      revision: 1,
    });
    const discovery = await discoverModels(
      {
        baseUrl: stub.baseUrl,
        endpointId: 'manual',
        credentialId,
        revision: 1,
        senderId: 'win-manual',
        probeModelId: 'manual-model-Exact',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(discovery.status, 'failed');
    assert.equal(discovery.errorCode, 'models_not_supported');
    assert.equal(discovery.catalogReadable, false);
    assert.deepEqual(discovery.models, []);
    assert.equal(discovery.usable, true);
    assert.equal(discovery.requestedModelId, 'manual-model-Exact');
    assert.equal(discovery.probe?.ok, true);
    assert.equal(discovery.probe?.modelId, 'manual-model-Exact');
    const post = stub.requests.find((request) => request.method === 'POST');
    assert.equal(
      (JSON.parse(post?.body ?? '{}') as { model?: string }).model,
      'manual-model-Exact',
    );

    const probe = await probeModel(
      {
        baseUrl: stub.baseUrl,
        endpointId: 'manual',
        credentialId,
        revision: 1,
        modelId: 'manual-model-Exact',
        senderId: 'win-manual',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(probe.ok, true);

    const rejected = await probeModel(
      {
        baseUrl: stub.baseUrl,
        endpointId: 'manual',
        credentialId,
        revision: 1,
        modelId: 'other-model',
        senderId: 'win-manual',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(rejected.ok, true);
  } finally {
    await stub.close();
  }
});

test('probe failure marks catalog readable but model unusable; list-free endpoint stays explicit', async () => {
  let probeMode: 'notfound' | 'reject-tools' = 'notfound';
  const stub = await startServer((req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      json(res, 200, { data: [{ id: 'model-a' }] });
      return;
    }
    if (req.method === 'POST' && req.url === '/chat/completions') {
      if (probeMode === 'notfound') {
        json(res, 404, { error: { message: 'model removed' } });
        return;
      }
      json(res, 400, { error: { message: 'tools are not supported' } });
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  try {
    const stage = new CredentialStage();
    const stageCredential = () =>
      stage.stage({
        apiKey: 'sk-probe-fail-secret',
        baseUrl: stub.baseUrl,
        endpointId: 'stub',
        senderId: 'win-probe-fail',
        revision: 1,
      });

    const missing = await discoverModels(
      {
        baseUrl: stub.baseUrl,
        endpointId: 'stub',
        credentialId: stageCredential(),
        revision: 1,
        senderId: 'win-probe-fail',
        probeModelId: 'model-a',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(missing.status, 'failed');
    assert.equal(missing.errorCode, 'model_not_found');
    assert.equal(missing.catalogReadable, true);
    assert.equal(missing.usable, false);
    assert.equal(missing.models.length, 1);
    assert.equal(missing.probe?.ok, false);

    probeMode = 'reject-tools';
    const rejected = await discoverModels(
      {
        baseUrl: stub.baseUrl,
        endpointId: 'stub',
        credentialId: stageCredential(),
        revision: 1,
        senderId: 'win-probe-fail',
        probeModelId: 'model-a',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.errorCode, 'probe_rejected');
    assert.equal(rejected.probe?.tools.value, false);
    assert.equal(rejected.probe?.tools.source, 'measured');
  } finally {
    await stub.close();
  }
});

test('probe timeout and abort are deterministic', async () => {
  const stub = await startServer((req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      json(res, 200, { data: [{ id: 'slow-model' }] });
      return;
    }
    setTimeout(() => {
      if (!res.writableEnded) probeJson(res);
    }, 100);
  });
  try {
    const stage = new CredentialStage();
    const credentialId = stage.stage({
      apiKey: 'sk-slow-secret',
      baseUrl: stub.baseUrl,
      endpointId: 'slow',
      senderId: 'win-slow',
      revision: 1,
    });
    const timedOut = await discoverModels(
      {
        baseUrl: stub.baseUrl,
        endpointId: 'slow',
        credentialId,
        revision: 1,
        senderId: 'win-slow',
        probeModelId: 'slow-model',
        timeoutMs: 20,
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(timedOut.status, 'failed');
    assert.equal(timedOut.errorCode, 'timeout');
    assert.equal(timedOut.catalogReadable, true);

    const controller = new AbortController();
    controller.abort();
    const aborted = await discoverModels(
      {
        baseUrl: stub.baseUrl,
        endpointId: 'slow',
        credentialId,
        revision: 1,
        senderId: 'win-slow',
        stage,
      },
      controller.signal,
    );
    assert.equal(aborted.status, 'failed');
    assert.equal(aborted.errorCode, 'aborted');
  } finally {
    await stub.close();
  }
});

test('T03 ConfigAuthority snapshot staging binds revision and revocation blocks runtime use', async () => {
  const stub = await startServer((req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      json(res, 200, { data: [{ id: 'model-a', context_window: 128_000 }] });
      return;
    }
    json(res, 404, { error: { message: 'not found' } });
  });
  const root = await mkdtemp(path.join(tmpdir(), 't05-authority-'));
  try {
    const vault = new MemoryCredentialVault();
    const authority = new ConfigAuthority(root, {
      vault,
      clock: { now: () => 1_767_000_000_000 },
    });
    const saved = await authority.save(0, {
      endpoint: { baseUrl: stub.baseUrl },
      modelId: 'auto',
      selection: 'auto',
      apiKey: 'sk-authority-secret',
    });
    const snapshot = await authority.snapshot(saved.rev);
    const stage = new CredentialStage();
    const credentialId = await stageSnapshotCredential(snapshot, {
      stage,
      senderId: 'win-authority',
      revision: snapshot.rev,
    });
    const discovery = await discoverModels(
      {
        baseUrl: snapshot.endpoint.baseUrl,
        endpointId: snapshot.endpoint.id,
        credentialId,
        revision: snapshot.rev,
        senderId: 'win-authority',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(discovery.status, 'ok');
    assert.equal(discovery.recommendedId, 'model-a');
    assert.equal(discovery.revision, saved.rev);

    // Same snapshot credentials cannot be used for a newer config revision.
    const mismatch = await discoverModels(
      {
        baseUrl: snapshot.endpoint.baseUrl,
        endpointId: snapshot.endpoint.id,
        credentialId,
        revision: saved.rev + 1,
        senderId: 'win-authority',
        stage,
      },
      new AbortController().signal,
    );
    assert.equal(mismatch.status, 'failed');
    assert.equal(mismatch.errorCode, 'credential_scope_mismatch');

    const runtime = await createModelRuntimeFromSnapshot(snapshot);
    assert.equal((await runtime.list())[0]?.id, 'model-a');

    // Revoke the key through T03; the live runtime rechecks on the next call.
    await authority.save(saved.rev, { apiKey: null });
    await assert.rejects(
      () => runtime.list(),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'MODEL_AUTH_FAILED',
    );
    await assert.rejects(
      () => createModelRuntimeFromSnapshot(snapshot),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'MODEL_AUTH_FAILED',
    );
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});
