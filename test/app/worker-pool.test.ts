import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runWorkerEntry } from '../../src/app/worker-entry.js';
import {
  deriveWorkerGrant,
  sanitizedWorkerEnv,
  type WorkerBroker,
  WorkerPool,
} from '../../src/app/worker-pool.js';
import { ERROR } from '../../src/contracts/errors.js';
import { scopeSchema } from '../../src/contracts/execution.js';
import {
  spawnAgentRequestSchema,
  type WorkerDecision,
  type WorkerParentMessage,
  type WorkerResult,
} from '../../src/contracts/worker.js';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';

/**
 * Focused checks for grant and environment derivation, admission, and IPC.
 */

test('sanitizedWorkerEnv keeps only runtime essentials and drops secrets', () => {
  const env = sanitizedWorkerEnv({
    PATH: '/usr/bin',
    HOME: '/home/user',
    SYSTEMROOT: 'C:\\Windows',
    TEMP: '/tmp',
    CAPYAGENT_API_KEY: 'secret',
    OPENAI_API_KEY: 'sk-secret',
    CAPYAGENT_DATA_ROOT: '/private/data',
    NODE_OPTIONS: '--inspect',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/user');
  assert.equal(env.SYSTEMROOT, 'C:\\Windows');
  assert.equal(env.TEMP, '/tmp');
  for (const forbidden of [
    'CAPYAGENT_API_KEY',
    'OPENAI_API_KEY',
    'CAPYAGENT_DATA_ROOT',
    'NODE_OPTIONS',
  ]) {
    assert.equal(env[forbidden], undefined);
  }
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH', 'SYSTEMROOT', 'TEMP']);
});

test('deriveWorkerGrant intersects scope, tools and window modes with parent capability', () => {
  const parentScope = scopeSchema.parse({
    workspaceRoots: ['/workspace', '/shared'],
    appIds: ['app-a', 'app-b'],
    accountAliases: ['acct-a'],
    effects: ['readFile', 'writeFile', 'tap'],
    networkOrigins: ['https://api.example.test'],
    rev: 7,
  });
  const request = spawnAgentRequestSchema.parse({
    goal: 'verify report',
    role: 'verify',
    scope: {
      workspaceRoots: ['/workspace', '/outside'],
      appIds: ['app-b', 'app-c'],
      accountAliases: ['acct-a', 'acct-b'],
      effects: ['writeFile', 'shell'],
      networkOrigins: ['https://api.example.test', 'https://evil.test'],
      tools: ['writeFile', 'shell', 'tap'],
      windows: [
        { windowId: 'win-1', mode: 'write' },
        { windowId: 'win-2', mode: 'write' },
        { windowId: 'win-3', mode: 'write' },
      ],
      rev: 99,
    },
  });
  const grant = deriveWorkerGrant({
    workerId: 'worker-1',
    request,
    parent: {
      runId: 'run-1',
      agentId: 'parent',
      rootAgentId: 'root',
      depth: 1,
      scope: parentScope,
      tools: ['readFile', 'writeFile', 'tap'],
      windows: [
        { windowId: 'win-1', mode: 'write' },
        { windowId: 'win-2', mode: 'read' },
      ],
    },
    traceId: 'trace:root/worker-1',
    parentTraceId: 'trace:root',
  });
  assert.equal(grant.depth, 2);
  assert.equal(grant.role, 'verify');
  assert.equal(grant.traceId, 'trace:root/worker-1');
  assert.equal(grant.parentTraceId, 'trace:root');
  assert.deepEqual(grant.scope.workspaceRoots, ['/workspace']);
  assert.deepEqual(grant.scope.appIds, ['app-b']);
  assert.deepEqual(grant.scope.accountAliases, ['acct-a']);
  assert.deepEqual(grant.scope.effects, ['writeFile']);
  assert.deepEqual(grant.scope.networkOrigins, ['https://api.example.test']);
  assert.equal(grant.scope.rev, 7, 'worker scope never claims a newer config revision');
  assert.deepEqual(grant.tools, ['writeFile', 'tap']);
  assert.deepEqual(grant.windows, [
    { windowId: 'win-1', mode: 'write' },
    { windowId: 'win-2', mode: 'read' },
  ]);
});

test('default admission allows three concurrent workers at depth 1 and rejects additional or deeper spawns', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'capyagent-t19-limits-'));
  const clock = { now: () => Date.now() };
  const ledger = await AttemptLedger.open({
    runDir: path.join(workspace, 'run'),
    runId: 'run-limits',
    clock,
  });
  const blockingBroker: WorkerBroker = {
    decide: () => new Promise<WorkerDecision>(() => undefined),
    executeEffect: async () => ({ ok: true, evidenceRefs: [], attemptIds: [] }),
  };
  const baseOptions = {
    runId: 'run-limits',
    parentAgentId: 'parent',
    parentScope: scopeSchema.parse({
      workspaceRoots: ['/workspace'],
      appIds: [],
      accountAliases: [],
      effects: ['readFile'],
      networkOrigins: [],
      rev: 1,
    }),
    parentTools: ['readFile'],
    parentWindows: [],
    ledger,
    broker: blockingBroker,
    clock,
    workerWorkspaceRoot: workspace,
  };
  const pool = new WorkerPool(baseOptions);
  const request = spawnAgentRequestSchema.parse({
    goal: 'wait',
    role: 'investigate',
    scope: {
      workspaceRoots: ['/workspace'],
      appIds: [],
      accountAliases: [],
      effects: ['readFile'],
      networkOrigins: [],
      tools: ['readFile'],
    },
  });
  const workers = await Promise.all([
    pool.spawnAgent(request),
    pool.spawnAgent(request),
    pool.spawnAgent(request),
  ]);
  assert.equal(pool.activeWorkers, 3);
  await assert.rejects(
    pool.spawnAgent(request),
    (error: unknown) =>
      (error as { code?: string }).code === ERROR.CONTRACT_PARAM_INVALID &&
      (error as { detail?: string }).detail === 'worker_parallel_limit',
  );
  pool.stopAccepting();
  await pool.cancelAll();
  assert.equal(pool.activeWorkers, 0);
  assert.equal(workers.length, 3);
  await assert.rejects(
    pool.spawnAgent(request),
    (error: unknown) =>
      (error as { code?: string }).code === ERROR.CONTRACT_PARAM_INVALID &&
      (error as { detail?: string }).detail === 'worker_admission_closed',
  );

  try {
    const childPool = new WorkerPool({
      ...baseOptions,
      parentDepth: 1,
      maxDepth: 1,
    });
    await assert.rejects(
      childPool.spawnAgent(request),
      (error: unknown) =>
        (error as { code?: string }).code === ERROR.CONTRACT_PARAM_INVALID &&
        (error as { detail?: string }).detail === 'worker_depth_limit',
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

for (const delivered of [true, false]) {
  test(
    delivered
      ? 'worker waits for a slow broker decision once IPC delivers its request'
      : 'worker fails when IPC does not deliver its request',
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const request = Promise.withResolvers<string>();
      let receive: ((message: WorkerParentMessage) => void) | undefined;
      let result: WorkerResult | undefined;
      const finished = runWorkerEntry({
        channel: {
          pid: 1,
          async send(message) {
            if (message.type === 'worker.rpc') {
              request.resolve(message.requestId);
              if (!delivered) await new Promise<never>(() => undefined);
            } else if (message.type === 'worker.result') {
              result = message.result;
            }
          },
          onMessage(handler) {
            receive = handler;
          },
          onDisconnect() {
            // The channel stays connected in these tests.
          },
          exit: (code) => assert.fail(`unexpected process exit ${code}`),
        },
      });
      const grant = {
        agentId: 'worker-1',
        runId: 'run-1',
        parentAgentId: 'parent',
        rootAgentId: 'parent',
        role: 'investigate' as const,
        depth: 1,
        scope: scopeSchema.parse({
          workspaceRoots: [],
          appIds: [],
          accountAliases: [],
          effects: [],
          networkOrigins: [],
          rev: 0,
        }),
        tools: [],
        windows: [],
        traceId: 'trace:parent/worker-1',
        parentTraceId: 'trace:parent',
      };
      const { scope, tools, windows, ...ref } = grant;
      const receiveMessage = receive;
      assert.ok(receiveMessage);
      receiveMessage({
        type: 'worker.bootstrap',
        schemaVersion: 1,
        worker: { ...ref, status: 'running', createdAt: new Date(0).toISOString() },
        grant: { ...ref, scope, tools, windows },
        task: { goal: 'finish the investigation' },
        workspaceDir: '/workspace',
      });
      const requestId = await Promise.race([
        request.promise,
        finished.then(() => assert.fail('worker stopped before sending its request')),
      ]);
      t.mock.timers.tick(120_000);
      if (delivered) {
        receiveMessage({
          type: 'worker.rpc.response',
          requestId,
          method: 'task.decide',
          ok: true,
          result: { kind: 'done', summary: 'investigation done', evidenceRefs: [], unresolved: [] },
        });
      }
      await finished;
      assert.equal(result?.status, delivered ? 'completed' : 'failed');
      if (delivered) {
        assert.equal(result?.summary, 'investigation done');
      } else {
        assert.deepEqual(result?.unresolved, ['worker_ipc_send_timeout']);
      }
    },
  );
}
