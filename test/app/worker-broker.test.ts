import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProductionWorkerBroker } from '../../src/app/worker-broker.js';
import type { WorkerPool } from '../../src/app/worker-pool.js';
import { envFingerprintSchema } from '../../src/contracts/device.js';
import { effectSchema } from '../../src/contracts/effect.js';
import { scopeSchema } from '../../src/contracts/execution.js';
import type { HostPort, ShellResult } from '../../src/contracts/host.js';
import type { ModelPort } from '../../src/contracts/model.js';
import type { WorkerGrant, WorkerRef } from '../../src/contracts/worker.js';
import type { AuthorizationGate } from '../../src/core/loop/ports.js';
import { FileActionJournal } from '../../src/core/trace/checkpoint.js';
import { DEFAULT_MOCK_WINDOW, MockDevice } from '../../src/device/mock/mock-device.js';

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const SNAPSHOT = {
  stepsUsed: 0,
  durationMs: 0,
  tokensUsed: 0,
  costUsed: null,
};

function ref(): WorkerRef {
  return {
    agentId: 'worker-1',
    runId: 'run-1',
    parentAgentId: 'main',
    rootAgentId: 'main',
    role: 'investigate',
    depth: 1,
    status: 'running',
    createdAt: new Date(NOW).toISOString(),
    traceId: 'trace:run-1/main/worker-1',
    parentTraceId: 'trace:run-1/main',
  };
}

function grant(workspace: string, tool = 'readFile'): WorkerGrant {
  return {
    agentId: 'worker-1',
    parentAgentId: 'main',
    rootAgentId: 'main',
    runId: 'run-1',
    role: 'investigate',
    depth: 1,
    scope: scopeSchema.parse({
      workspaceRoots: [workspace],
      appIds: [],
      accountAliases: [],
      effects: [tool],
      networkOrigins: [],
      rev: 1,
    }),
    tools: [tool],
    windows: [],
    traceId: 'trace:run-1/main/worker-1',
    parentTraceId: 'trace:run-1/main',
  };
}

test('production worker broker routes model decisions through authorization and host', async () => {
  const workspace = '/workspace';
  const path = `${workspace}/notes.txt`;
  let consumed: string | undefined;
  let reserved = 0;
  const model: ModelPort = {
    profile: {
      id: 'fake',
      endpointId: 'fake',
      modelId: 'fake',
      credentialRef: 'none',
      capabilities: {
        imageInput: false,
        structuredOutput: 'text_only',
        portableSchema: false,
        contextWindowTokens: 8_192,
        maxOutputTokens: 512,
        streaming: false,
      },
    },
    act: async (_input, opts) => {
      const accounting = opts.accounting;
      if (accounting?.ledger !== undefined) {
        const ceiling =
          typeof accounting.ceiling === 'function'
            ? accounting.ceiling({ inputTokens: 20, rawInputTokens: 20, factor: 1 })
            : accounting.ceiling;
        const attemptId = await accounting.ledger.reserve(accounting.ref, ceiling);
        await accounting.ledger.settle(attemptId, {
          purpose: 'act',
          modelVersion: 'fake',
          providerRequestId: null,
          status: 'ok',
          usage: {
            inputTokens: 20,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            inputRelation: 'exclusive',
          },
          cost: null,
          durationMs: 1,
        });
      }
      return {
        action: {
          kind: 'readFile',
          path,
          expectedPost: [],
          sideEffect: 'readOnly',
          reason: 'read notes',
        },
        rawText: '{}',
        usage: { inputTokens: 20, outputTokens: 5, imageCount: null, costUsd: null },
        callId: 'call-1',
        attemptId: 'attempt-1',
      };
    },
    summarize: async () => {
      throw new Error('unused');
    },
  };
  const authorization: AuthorizationGate = {
    request: async () => ({ authId: 'auth-1', granted: true }),
    authorizeEffect: async (effect) => ({
      authId: `auth-${effect.id}`,
      granted: true,
      grantId: 'grant-1',
      prompted: false,
    }),
    consumeEffect: (grantId) => {
      consumed = grantId;
    },
  };
  const host = {
    readFile: async ({ path: file }: { path: string }) => ({
      path: file,
      content: 'hello',
      size: 5,
      mtimeMs: NOW,
      encoding: 'utf8',
      truncated: false,
    }),
  } as unknown as HostPort;
  const pool = {
    reserveWorkerAttempt: async () => {
      reserved += 1;
      return 'worker-attempt-1';
    },
    settleWorkerAttempt: async () => SNAPSHOT,
  } as unknown as WorkerPool;
  const broker = createProductionWorkerBroker({
    model,
    host,
    authorization,
    clock: { now: () => NOW },
    runId: 'run-1',
    parentAgentId: 'main',
    workspaceRoot: workspace,
    getPool: () => pool,
  });
  const worker = ref();
  const workerGrant = grant(workspace);
  const decision = await broker.decide({
    worker,
    grant: workerGrant,
    goal: 'read notes',
    step: 1,
    history: [],
    signal: new AbortController().signal,
  });
  assert.equal(decision.kind, 'effect');
  if (decision.kind !== 'effect') return;
  assert.equal(reserved, 1);
  assert.equal(decision.effect.kind, 'readFile');
  assert.equal(decision.effect.resource, path);
  const result = await broker.executeEffect({
    worker,
    grant: workerGrant,
    effect: effectSchema.parse({
      ...decision.effect,
      id: 'delegated-effect',
      parent: { runId: 'run-1', agentId: 'main' },
    }),
    step: 1,
    signal: new AbortController().signal,
  });
  assert.equal(result.ok, true);
  assert.equal(consumed, 'grant-1');
  assert.match(result.summary ?? '', /hello/);
});

test('production worker broker distinguishes failed shell receipts from uncertain dispatch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capy-worker-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = new FileActionJournal(root);
  const worker = ref();
  const workerGrant = grant(root, 'shell');
  const model: ModelPort = {
    profile: {
      id: 'fake',
      endpointId: 'fake',
      modelId: 'fake',
      credentialRef: 'none',
      capabilities: {
        imageInput: false,
        structuredOutput: 'text_only',
        portableSchema: false,
        contextWindowTokens: 8_192,
        maxOutputTokens: 512,
        streaming: false,
      },
    },
    act: async () => ({
      action: {
        kind: 'shell',
        command: 'exit 7',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'run test command',
      },
      rawText: '{}',
      usage: { inputTokens: 20, outputTokens: 5, imageCount: null, costUsd: null },
      callId: 'call-1',
    }),
    summarize: async () => {
      throw new Error('unused');
    },
  };
  const cases = [
    {
      name: 'nonzero exit',
      report: { exitCode: 7, timedOut: false },
      status: 'sent',
      passed: false,
    },
    { name: 'timeout', report: { exitCode: null, timedOut: true }, status: 'sent', passed: false },
    { name: 'no host receipt', report: undefined, status: 'unknown', passed: undefined },
  ] as const;
  for (const [index, { name, report, status, passed }] of cases.entries()) {
    await t.test(name, async () => {
      const broker = createProductionWorkerBroker({
        chat: {
          journal,
          preview: () => undefined,
          onTool: () => undefined,
          continuity: async () => {
            throw new Error('unused');
          },
        },
        model,
        host: {
          async runShell({ command }: Parameters<HostPort['runShell']>[0]): Promise<ShellResult> {
            assert.equal(command, 'exit 7');
            if (!report) throw new Error('process cleanup could not be confirmed');
            return {
              ...report,
              stdout: '',
              stderr: 'command failed',
              truncated: false,
              durationMs: 12,
            };
          },
        } as HostPort,
        authorization: {
          request: async () => ({ authId: 'auth', granted: false }),
          authorizeEffect: async () => ({ authId: 'auth', granted: true, grantId: 'grant-1' }),
          consumeEffect: () => undefined,
        },
        clock: { now: () => NOW },
        runId: worker.runId,
        parentAgentId: worker.parentAgentId,
        workspaceRoot: root,
        getPool: () => undefined,
      });
      const request = {
        worker,
        grant: workerGrant,
        step: index + 1,
        signal: new AbortController().signal,
      };
      const decision = await broker.decide({ ...request, goal: 'run test command', history: [] });
      assert.ok(decision.kind === 'effect');
      const result = await broker.executeEffect({ ...request, effect: decision.effect });
      assert.equal(result.ok, false);
      assert.equal(result.errorCode, 'worker_effect_failed');
      assert.deepEqual(result.evidenceRefs, []);
      const receipt = (await journal.read(worker.runId)).find(
        (entry) => entry.actionId === decision.effect.id,
      );
      assert.equal(receipt?.sideEffect, 'dangerous');
      assert.equal(receipt?.status, status);
      assert.equal(receipt?.verification?.passed, passed);
    });
  }
});

test('production worker broker executes granted device effects on a fresh binding', async () => {
  const window = DEFAULT_MOCK_WINDOW;
  const rawEnv = await readFile('test/fixtures/golden/v1/env.json', 'utf8');
  const envFingerprint = envFingerprintSchema.parse(JSON.parse(rawEnv));
  const devices: MockDevice[] = [];
  const model: ModelPort = {
    profile: {
      id: 'fake',
      endpointId: 'fake',
      modelId: 'fake',
      credentialRef: 'none',
      capabilities: {
        imageInput: false,
        structuredOutput: 'text_only',
        portableSchema: false,
        contextWindowTokens: 8_192,
        maxOutputTokens: 512,
        streaming: false,
      },
    },
    act: async () => ({
      action: {
        kind: 'tap',
        target: { strategy: 'normalized', x: 0.5, y: 0.5 },
        expectedPost: [],
        sideEffect: 'reversible',
        reason: 'tap target',
      },
      rawText: '{}',
      usage: { inputTokens: 20, outputTokens: 5, imageCount: null, costUsd: null },
      callId: 'call-1',
    }),
    summarize: async () => {
      throw new Error('unused');
    },
  };
  const broker = createProductionWorkerBroker({
    model,
    authorization: {
      request: async () => ({ authId: 'auth', granted: true }),
      authorizeEffect: async (effect) => ({
        authId: `auth-${effect.id}`,
        granted: true,
        grantId: 'grant-1',
        prompted: false,
      }),
    },
    clock: { now: () => NOW },
    runId: 'run-1',
    parentAgentId: 'main',
    getPool: () => undefined,
    createDevice: () => {
      const device = new MockDevice({ clock: () => NOW, acceptedModes: ['post_message'] });
      devices.push(device);
      return {
        device,
        createProbe: async () => ({
          run: async () => ({
            inputMode: 'post_message',
            captureMode: 'frame_pool',
            cacheHit: false,
            evidenceRefs: [],
            envFingerprint,
            clientArea: { width: 400, height: 300 },
          }),
        }),
      };
    },
    gameProfileRef: envFingerprint.gameProfileRef,
    probeRequest: (bindingId) => ({
      schemaVersion: 1,
      sessionId: 'session-1',
      mode: 'explore',
      goal: { text: 'tap target', taskGoalType: 'custom' },
      gameProfileRef: envFingerprint.gameProfileRef,
      windowBindingId: bindingId,
      params: {},
      authorizationRefs: [],
    }),
    resolveWindowTarget: (windowId) =>
      windowId === 'window-1'
        ? {
            desktopId: 'desktop:default',
            pid: window.pid,
            processStartedAt: window.processStartedAt,
            hwndHex: window.hwndHex,
            generation: 0,
            accountScope: 'default',
          }
        : undefined,
  });
  const worker = ref();
  const workerGrant: WorkerGrant = {
    ...grant('/workspace'),
    tools: ['tap'],
    windows: [{ windowId: 'window-1', mode: 'write' }],
  };
  const decision = await broker.decide({
    worker,
    grant: workerGrant,
    goal: 'tap target',
    step: 1,
    history: [],
    signal: new AbortController().signal,
  });
  assert.equal(decision.kind, 'effect');
  if (decision.kind !== 'effect') return;
  assert.equal(decision.effect.resource, 'window:window-1');
  const result = await broker.executeEffect({
    worker,
    grant: workerGrant,
    effect: decision.effect,
    step: 1,
    signal: new AbortController().signal,
  });
  assert.equal(result.ok, true, result.summary);
  assert.match(result.summary ?? '', /tap sent/);
  assert.equal(devices.length, 1);
  assert.equal(devices[0]?.callsLog.filter((call) => call.method === 'click').length, 1);
});

test('production worker broker refuses effects that were never proposed', async () => {
  const broker = createProductionWorkerBroker({
    model: {
      profile: {
        id: 'fake',
        endpointId: 'fake',
        modelId: 'fake',
        credentialRef: 'none',
        capabilities: {
          imageInput: false,
          structuredOutput: 'text_only',
          portableSchema: false,
          contextWindowTokens: 8_192,
          maxOutputTokens: 512,
          streaming: false,
        },
      },
      act: async () => {
        throw new Error('model should not be called');
      },
      summarize: async () => {
        throw new Error('model should not be called');
      },
    },
    authorization: { request: async () => ({ authId: 'auth', granted: true }) },
    clock: { now: () => NOW },
    runId: 'run-1',
    parentAgentId: 'main',
    getPool: () => undefined,
  });
  const result = await broker.executeEffect({
    worker: ref(),
    grant: grant('/workspace'),
    effect: effectSchema.parse({
      id: 'forged',
      runId: 'run-1',
      agentId: 'worker-1',
      stepId: 'worker-step-1',
      kind: 'readFile',
      resource: '/workspace/notes.txt',
      normalizedArgsHash: 'a'.repeat(64),
      scopeRev: 1,
      risk: 'readOnly',
      expiresAt: new Date(NOW + 60_000).toISOString(),
    }),
    step: 1,
    signal: new AbortController().signal,
  });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'worker_effect_unmatched');
});
