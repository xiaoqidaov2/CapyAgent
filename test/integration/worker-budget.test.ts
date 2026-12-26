import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createNodeForkTransport,
  type WorkerBroker,
  type WorkerChildTransport,
  WorkerPool,
  type WorkerProcessFactory,
  type WorkerProcessSpec,
} from '../../src/app/worker-pool.js';
import { createCliWorkerPool } from '../../src/cli/worker.js';
import { effectSchema } from '../../src/contracts/effect.js';
import { ERROR } from '../../src/contracts/errors.js';
import type { Scope } from '../../src/contracts/execution.js';
import { scopeSchema } from '../../src/contracts/execution.js';
import type { ModelAttemptOutcome } from '../../src/contracts/model.js';
import {
  type SpawnAgentRequest,
  spawnAgentRequestSchema,
  type WorkerDecision,
  type WorkerEffectResult,
} from '../../src/contracts/worker.js';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';

/**
 * G4 / T19 acceptance: isolated subagent contexts, durable usage accounting,
 * least-privilege grants, fresh effect delegation, linked child evidence and
 * real forked worker IPC.
 */

const RUN_ID = 'run-1';
const PARENT_ID = 'parent-agent';
const WORKSPACE = '/workspace-root';

function parentScope(workspace = WORKSPACE): Scope {
  return scopeSchema.parse({
    workspaceRoots: [workspace],
    appIds: ['app-a'],
    accountAliases: ['acct-a'],
    effects: ['readFile', 'writeFile', 'tap', 'shell', 'spawnAgent'],
    networkOrigins: ['https://api.example.test'],
    rev: 3,
  });
}

const PARENT_TOOLS = ['readFile', 'writeFile', 'tap', 'osClick', 'shell'];
const PARENT_WINDOWS = [
  { windowId: 'win-1', mode: 'write' as const },
  { windowId: 'win-2', mode: 'write' as const },
];

function spawnRequest(
  overrides: {
    goal?: string;
    scope?: Partial<SpawnAgentRequest['scope']>;
    role?: SpawnAgentRequest['role'];
    workspace?: string;
  } = {},
): SpawnAgentRequest {
  const workspace = overrides.workspace ?? WORKSPACE;
  return spawnAgentRequestSchema.parse({
    goal: overrides.goal ?? 'investigate the report',
    role: overrides.role ?? 'investigate',
    scope: {
      workspaceRoots: [workspace],
      appIds: ['app-a'],
      accountAliases: ['acct-a'],
      effects: ['readFile', 'writeFile', 'tap'],
      networkOrigins: [],
      tools: ['readFile', 'writeFile', 'tap'],
      windows: [{ windowId: 'win-1', mode: 'read' }],
      ...overrides.scope,
    },
  });
}

function makeBroker(
  handlers: { decide?: WorkerBroker['decide']; executeEffect?: WorkerBroker['executeEffect'] } = {},
): WorkerBroker {
  return {
    decide:
      handlers.decide ??
      (async () => ({
        kind: 'done',
        summary: 'worker finished',
        evidenceRefs: [],
        unresolved: [],
      })),
    executeEffect:
      handlers.executeEffect ?? (async () => ({ ok: true, evidenceRefs: [], attemptIds: [] })),
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  return Promise.withResolvers<T>();
}

function makeEffect(workspace: string, overrides: Record<string, unknown> = {}) {
  return effectSchema.parse({
    id: 'parent-effect-1',
    runId: RUN_ID,
    agentId: PARENT_ID,
    stepId: 'step-1',
    kind: 'writeFile',
    resource: path.join(workspace, 'out.txt'),
    normalizedArgsHash: 'a'.repeat(64),
    scopeRev: 3,
    risk: 'irreversible',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    workspace,
    authorizationRef: 'old-parent-grant',
    planApproved: true,
    modelReportedRisk: 'readOnly',
    ...overrides,
  });
}

async function tempLayout(): Promise<{ root: string; workspace: string; runDir: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'capyagent-t19-'));
  const workspace = path.join(root, 'workspace');
  const runDir = path.join(root, 'run');
  await mkdir(workspace, { recursive: true });
  await mkdir(runDir, { recursive: true });
  return { root, workspace, runDir };
}

function openLedger(runDir: string, clock = { now: () => Date.now() }): Promise<AttemptLedger> {
  return AttemptLedger.open({ runDir, runId: RUN_ID, clock });
}

const modelOutcome: ModelAttemptOutcome = {
  purpose: 'act',
  modelVersion: 'stub-model',
  status: 'ok',
  usage: {
    inputTokens: 700,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputRelation: 'exclusive',
  },
  cost: { amount: 0.125, currency: 'USD', source: 'provider' },
  durationMs: 5,
};

test('concurrent workers finish after their model and effects complete and account for each send once', async () => {
  const layout = await tempLayout();
  const decideGate = deferred<void>();
  const startedAt = Date.UTC(2026, 11, 23);
  let now = startedAt;
  const clock = { now: () => now };
  const ledger = await openLedger(layout.runDir, clock);
  const pool = new WorkerPool({
    runId: RUN_ID,
    parentAgentId: PARENT_ID,
    parentScope: parentScope(layout.workspace),
    parentTools: PARENT_TOOLS,
    parentWindows: PARENT_WINDOWS,
    ledger,
    clock,
    workerWorkspaceRoot: layout.workspace,
    broker: makeBroker({
      decide: async ({ worker, step, history }) => {
        await decideGate.promise;
        const attemptId = await pool.reserveWorkerAttempt(
          worker.agentId,
          { requestId: `${worker.agentId}-${step}`, stepId: `step-${step}` },
          { maxInputTokens: 800, maxOutputTokens: 300 },
          modelOutcome.modelVersion,
        );
        await pool.settleWorkerAttempt(worker.agentId, attemptId, modelOutcome);
        if (step === 1) {
          // A duplicate response must not change either the root or child usage.
          await pool.settleWorkerAttempt(worker.agentId, attemptId, {
            ...modelOutcome,
            cost: null,
          });
        }
        if (step === 8) {
          return {
            kind: 'done',
            summary: `${history.length} findings`,
            evidenceRefs: [],
            unresolved: [],
          };
        }
        return {
          kind: 'effect',
          effect: makeEffect(layout.workspace, {
            kind: 'readFile',
            risk: 'readOnly',
            stepId: `step-${step}`,
            expiresAt: new Date(now + 60_000).toISOString(),
          }),
        };
      },
    }),
  });
  try {
    await ledger.recordStep();
    const parentAttempt = await ledger.reserve(
      { requestId: 'parent-act', runId: RUN_ID, agentId: PARENT_ID },
      { maxInputTokens: 800, maxOutputTokens: 300 },
    );
    await ledger.settle(parentAttempt, modelOutcome);

    const request = spawnRequest({ workspace: layout.workspace });
    const refs = await Promise.all([pool.spawnAgent(request), pool.spawnAgent(request)]);
    assert.equal(pool.activeWorkers, 2);
    // No attempt or estimate is recorded just for admitting a worker.
    assert.equal((await ledger.snapshot()).attempts, 1);

    now += 180_000;
    decideGate.resolve();
    const results = await Promise.all(refs.map(({ agentId }) => pool.joinAgent(agentId)));
    for (const result of results) {
      assert.equal(result.status, 'completed');
      assert.equal(result.summary, '7 findings');
      assert.equal(new Set(result.attemptIds).size, 8);
      assert.deepEqual(await pool.joinAgent(result.agentId), result);
    }
    assert.equal(pool.activeWorkers, 0);
    for (const node of pool.tree().workers) {
      assert.deepEqual(node.cost, {
        stepsUsed: 8,
        durationMs: 180_000,
        tokensUsed: 7_200,
        costUsd: 1,
      });
    }
    const attempts = await ledger.listAttempts();
    assert.equal(attempts.length, 17);
    for (const result of results) {
      assert.deepEqual(
        attempts
          .filter(({ ref }) => ref.agentId === result.agentId)
          .map(({ attemptId }) => attemptId),
        result.attemptIds,
      );
    }
    const root = await ledger.snapshot();
    assert.equal(root.stepsUsed, 1, 'worker decisions do not increment parent steps');
    assert.equal(root.durationMs, 180_000, 'overlapping worker time is not added to parent time');
    assert.equal(root.tokensUsed, 15_300);
    assert.equal(root.costUsed, 2.125);
    assert.equal(root.reservedTokens, 0);
    assert.equal(root.settledAttempts, 17);
  } finally {
    decideGate.resolve();
    await pool.cancelAll();
    await rm(layout.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('process death closes an in-flight model attempt with unknown reported usage', async () => {
  const layout = await tempLayout();
  const ledger = await openLedger(layout.runDir);
  const attemptStarted = deferred<string>();
  let child: WorkerChildTransport | undefined;
  const pool = new WorkerPool({
    runId: RUN_ID,
    parentAgentId: PARENT_ID,
    parentScope: parentScope(layout.workspace),
    ledger,
    workerWorkspaceRoot: layout.workspace,
    processFactory: (spec) => {
      child = createNodeForkTransport(spec);
      return child;
    },
    broker: makeBroker({
      decide: async ({ worker }) => {
        const attemptId = await pool.reserveWorkerAttempt(
          worker.agentId,
          { requestId: 'interrupted-send' },
          { maxInputTokens: 300, maxOutputTokens: 0 },
          modelOutcome.modelVersion,
        );
        attemptStarted.resolve(attemptId);
        return new Promise<WorkerDecision>(() => undefined);
      },
    }),
  });
  try {
    const ref = await pool.spawnAgent(spawnRequest({ workspace: layout.workspace }));
    const attemptId = await attemptStarted.promise;
    assert.equal((await ledger.listAttempts())[0]?.status, 'open');
    assert.ok(child);
    child.kill();
    const result = await pool.joinAgent(ref.agentId);
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.attemptIds, [attemptId]);
    assert.equal(pool.activeWorkers, 0);
    assert.deepEqual(await pool.joinAgent(ref.agentId), result);
    const attempts = await ledger.listAttempts();
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.outcome?.status, 'unknown');
    const root = await ledger.snapshot();
    assert.equal(root.tokensUsed, 0);
    assert.equal(root.reservedTokens, 300);
    assert.equal(root.costUsed, null);
    assert.equal(root.settledAttempts, 1);
    assert.equal(pool.tree().workers[0]?.cost.costUsd, null);
    assert.equal(pool.tree().workers[0]?.cost.tokensUsed, 300);
  } finally {
    await pool.cancelAll();
    await rm(layout.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('cancelling during ledger reservation prevents sending and settles the reservation', async () => {
  const layout = await tempLayout();
  const ledger = await openLedger(layout.runDir);
  const reservationPersisted = deferred<string>();
  const releaseReservation = deferred<void>();
  let sent = false;
  const pool = new WorkerPool({
    runId: RUN_ID,
    parentAgentId: PARENT_ID,
    parentScope: parentScope(layout.workspace),
    ledger: {
      async reserve(ref, ceiling) {
        const attemptId = await ledger.reserve(ref, ceiling);
        reservationPersisted.resolve(attemptId);
        await releaseReservation.promise;
        return attemptId;
      },
      settle: (attemptId, outcome) => ledger.settle(attemptId, outcome),
    },
    workerWorkspaceRoot: layout.workspace,
    broker: makeBroker({
      decide: async ({ worker }) => {
        await pool.reserveWorkerAttempt(
          worker.agentId,
          { requestId: 'cancelled-before-send' },
          { maxInputTokens: 300, maxOutputTokens: 0 },
          modelOutcome.modelVersion,
        );
        sent = true;
        return { kind: 'done', summary: 'returned model output', evidenceRefs: [], unresolved: [] };
      },
    }),
  });
  try {
    const ref = await pool.spawnAgent(spawnRequest({ workspace: layout.workspace }));
    const attemptId = await reservationPersisted.promise;
    const cancellation = pool.cancelAgent(ref.agentId);
    releaseReservation.resolve();
    await cancellation;
    const result = await pool.joinAgent(ref.agentId);
    assert.equal(result.status, 'cancelled');
    assert.equal(sent, false);
    assert.deepEqual(result.attemptIds, [attemptId]);
    assert.equal((await ledger.listAttempts())[0]?.outcome?.status, 'unknown');
  } finally {
    releaseReservation.resolve();
    await pool.cancelAll();
    await rm(layout.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('parent revoke cascade-cancels active workers, seals writes and dispatches no late effects', async () => {
  const layout = await tempLayout();
  try {
    const ledger = await openLedger(layout.runDir);
    const effectStarted = deferred<void>();
    const pool = new WorkerPool({
      runId: RUN_ID,
      parentAgentId: PARENT_ID,
      parentScope: parentScope(layout.workspace),
      parentTools: PARENT_TOOLS,
      parentWindows: PARENT_WINDOWS,
      ledger,
      workerWorkspaceRoot: layout.workspace,
      broker: makeBroker({
        decide: async (input) => {
          if (input.goal === 'trigger-effect') {
            return {
              kind: 'effect',
              effect: makeEffect(layout.workspace, {
                kind: 'tap',
                resource: 'window:win-1',
                risk: 'irreversible',
                requiresForeground: true,
                workspace: undefined,
              }),
            };
          }
          return new Promise<WorkerDecision>(() => undefined);
        },
        executeEffect: (input) => {
          effectStarted.resolve();
          return new Promise<WorkerEffectResult>((_resolve, reject) => {
            input.signal.addEventListener('abort', () => {
              reject(new Error('aborted before dispatch'));
            });
          });
        },
      }),
    });
    const first = await pool.spawnAgent(
      spawnRequest({
        workspace: layout.workspace,
        scope: { windows: [{ windowId: 'win-2', mode: 'read' }] },
      }),
    );
    const second = await pool.spawnAgent(
      spawnRequest({
        workspace: layout.workspace,
        scope: { windows: [{ windowId: 'win-2', mode: 'read' }] },
      }),
    );
    const third = await pool.spawnAgent(
      spawnRequest({
        workspace: layout.workspace,
        goal: 'trigger-effect',
        scope: {
          windows: [{ windowId: 'win-1', mode: 'write' }],
          effects: ['readFile', 'writeFile', 'tap'],
        },
      }),
    );
    assert.equal(pool.activeWorkers, 3);
    await effectStarted.promise;

    // Parent revocation seals writes first and aborts the in-flight effect.
    await pool.cancelAgent(PARENT_ID);
    assert.equal(pool.activeWorkers, 0);
    assert.equal(pool.lateEffects, 0);
    assert.equal(pool.stoppedAccepting, true);
    for (const ref of [first, second, third]) {
      const result = await pool.joinAgent(ref.agentId);
      assert.equal(result.status, 'cancelled');
    }
    assert.equal(pool.lateEffects, 0);

    // No new work is accepted after parent revocation.
    await assert.rejects(
      pool.spawnAgent(spawnRequest({ workspace: layout.workspace })),
      (error: unknown) =>
        (error as { code?: string }).code === ERROR.CONTRACT_PARAM_INVALID &&
        (error as { detail?: string }).detail === 'worker_admission_closed',
    );
    // Once sealed, delegation is denied and never counted as a late effect.
    assert.throws(
      () => pool.delegateEffect(third.agentId, makeEffect(layout.workspace)),
      (error: unknown) => (error as { code?: string }).code === ERROR.DEVICE_CANCELLED,
    );
    assert.equal(pool.lateEffects, 0);
  } finally {
    await rm(layout.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('read-only windows are shared, writes are exclusive, and grants are intersected', async () => {
  const layout = await tempLayout();
  try {
    const ledger = await openLedger(layout.runDir);
    const pool = new WorkerPool({
      runId: RUN_ID,
      parentAgentId: PARENT_ID,
      parentScope: parentScope(layout.workspace),
      parentTools: PARENT_TOOLS,
      parentWindows: [...PARENT_WINDOWS, { windowId: 'win-3', mode: 'read' as const }],
      ledger,
      workerWorkspaceRoot: layout.workspace,
      broker: makeBroker({
        decide: () => new Promise<WorkerDecision>(() => undefined),
      }),
    });
    const readWorker1 = await pool.spawnAgent(spawnRequest({ workspace: layout.workspace }));
    const readWorker2 = await pool.spawnAgent(spawnRequest({ workspace: layout.workspace }));
    assert.equal(pool.activeWorkers, 2);
    // Both shared read grants succeed; a writer conflicts with them.
    await assert.rejects(
      pool.spawnAgent(
        spawnRequest({
          workspace: layout.workspace,
          scope: { windows: [{ windowId: 'win-1', mode: 'write' }] },
        }),
      ),
      (error: unknown) =>
        (error as { code?: string }).code === ERROR.CONTRACT_PARAM_INVALID &&
        (error as { detail?: string }).detail === 'worker_window_busy',
    );
    await pool.cancelAgent(readWorker1.agentId);
    await pool.cancelAgent(readWorker2.agentId);

    const outside = path.join(path.dirname(layout.workspace), 'outside.txt');
    const writer = await pool.spawnAgent(
      spawnRequest({
        workspace: layout.workspace,
        scope: {
          workspaceRoots: [layout.workspace, outside],
          appIds: ['app-a', 'app-b'],
          accountAliases: ['acct-a', 'acct-b'],
          effects: ['writeFile', 'tap'],
          tools: ['writeFile', 'tap'],
          windows: [{ windowId: 'win-1', mode: 'write' }],
          networkOrigins: ['https://api.example.test', 'https://evil.test'],
        },
      }),
    );
    // A different window remains available for another exclusive writer.
    const otherWriter = await pool.spawnAgent(
      spawnRequest({
        workspace: layout.workspace,
        scope: { windows: [{ windowId: 'win-2', mode: 'write' }] },
      }),
    );
    assert.notEqual(otherWriter.agentId, writer.agentId);
    // Readers are excluded by an exclusive writer on the same window.
    await assert.rejects(
      pool.spawnAgent(spawnRequest({ workspace: layout.workspace })),
      (error: unknown) =>
        (error as { code?: string }).code === ERROR.CONTRACT_PARAM_INVALID &&
        (error as { detail?: string }).detail === 'worker_window_busy',
    );

    // Parent has only read on win-3: task request for write stays read-only.
    const readOnlyWin = await pool.spawnAgent(
      spawnRequest({
        workspace: layout.workspace,
        scope: {
          windows: [{ windowId: 'win-3', mode: 'write' }],
          effects: ['readFile', 'tap'],
          tools: ['readFile', 'tap'],
        },
      }),
    );

    const spawned = pool
      .traceEvents()
      .filter((event) => event.type === 'worker.spawned')
      .map((event) => (event.type === 'worker.spawned' ? event.grant : undefined))
      .filter((grant): grant is NonNullable<typeof grant> => grant !== undefined);
    const writerGrant = spawned.find((grant) => grant.agentId === writer.agentId);
    assert.ok(writerGrant !== undefined);
    assert.deepEqual(writerGrant.tools, ['writeFile', 'tap']);
    assert.deepEqual(writerGrant.scope.workspaceRoots, [layout.workspace]);
    assert.deepEqual(writerGrant.scope.appIds, ['app-a']);
    assert.deepEqual(writerGrant.scope.accountAliases, ['acct-a']);
    assert.deepEqual(writerGrant.scope.effects, ['writeFile', 'tap']);
    assert.deepEqual(writerGrant.scope.networkOrigins, ['https://api.example.test']);
    assert.deepEqual(writerGrant.windows, [{ windowId: 'win-1', mode: 'write' }]);
    const readOnlyGrant = spawned.find((grant) => grant.agentId === readOnlyWin.agentId);
    assert.deepEqual(readOnlyGrant?.windows, [{ windowId: 'win-3', mode: 'read' }]);

    // Delegation creates a fresh effect bound to the worker, strips inherited
    // approvals, and enforces workspace/tool/window/network grants.
    const delegated = pool.delegateEffect(
      writer.agentId,
      makeEffect(layout.workspace, {
        workspace: layout.workspace,
        authorizationRef: 'parent-grant',
        planApproved: true,
      }),
    );
    assert.equal(delegated.agentId, writer.agentId);
    assert.equal(delegated.scopeRev, 3);
    assert.equal(delegated.parent?.agentId, PARENT_ID);
    assert.equal(delegated.authorizationRef, undefined);
    assert.equal(delegated.planApproved, undefined);
    assert.notEqual(delegated.id, 'parent-effect-1');
    assert.throws(
      () =>
        pool.delegateEffect(
          writer.agentId,
          makeEffect(layout.workspace, {
            kind: 'shell',
            resource: 'echo hi',
            workspace: layout.workspace,
          }),
        ),
      (error: unknown) => (error as { code?: string }).code === ERROR.AUTHORIZATION_REQUIRED,
    );
    assert.throws(
      () =>
        pool.delegateEffect(
          writer.agentId,
          makeEffect(layout.workspace, { workspace: outside, resource: outside }),
        ),
      (error: unknown) => (error as { code?: string }).code === ERROR.AUTHORIZATION_REQUIRED,
    );
    const allowedNetwork = pool.delegateEffect(
      writer.agentId,
      makeEffect(layout.workspace, {
        kind: 'tap',
        resource: 'https://api.example.test/call',
        risk: 'readOnly',
        workspace: undefined,
      }),
    );
    assert.equal(allowedNetwork.resource, 'https://api.example.test/call');
    assert.throws(
      () =>
        pool.delegateEffect(
          writer.agentId,
          makeEffect(layout.workspace, {
            kind: 'tap',
            resource: 'https://evil.test/call',
            risk: 'readOnly',
            workspace: undefined,
          }),
        ),
      (error: unknown) => (error as { code?: string }).code === ERROR.AUTHORIZATION_REQUIRED,
    );
    const windowEffect = pool.delegateEffect(
      writer.agentId,
      makeEffect(layout.workspace, {
        kind: 'tap',
        resource: 'window:win-1',
        risk: 'irreversible',
        workspace: undefined,
      }),
    );
    assert.equal(windowEffect.resource, 'window:win-1');

    // A read-only window grant can observe but cannot dispatch a write effect.
    const readOnlyEffect = pool.delegateEffect(
      readOnlyWin.agentId,
      makeEffect(layout.workspace, {
        kind: 'tap',
        resource: 'window:win-3',
        risk: 'readOnly',
        workspace: undefined,
      }),
    );
    assert.equal(readOnlyEffect.risk, 'readOnly');
    assert.throws(
      () =>
        pool.delegateEffect(
          readOnlyWin.agentId,
          makeEffect(layout.workspace, {
            kind: 'tap',
            resource: 'window:win-3',
            risk: 'irreversible',
            workspace: undefined,
          }),
        ),
      (error: unknown) => (error as { code?: string }).code === ERROR.AUTHORIZATION_REQUIRED,
    );

    await pool.cancelAll();
    assert.equal(pool.activeWorkers, 0);
  } finally {
    await rm(layout.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('parent summary claim cites child evidence, surfaces output conflicts, and keeps child traces linked', async () => {
  const layout = await tempLayout();
  try {
    const ledger = await openLedger(layout.runDir);
    const specs: WorkerProcessSpec[] = [];
    const capturingFactory: WorkerProcessFactory = (spec) => {
      specs.push(spec);
      return createNodeForkTransport(spec);
    };
    let pool!: WorkerPool;
    const attemptsByWorker = new Map<string, string>();
    pool = new WorkerPool({
      runId: RUN_ID,
      parentAgentId: PARENT_ID,
      parentScope: parentScope(layout.workspace),
      parentTools: PARENT_TOOLS,
      parentWindows: PARENT_WINDOWS,
      ledger,
      processFactory: capturingFactory,
      workerWorkspaceRoot: layout.workspace,
      env: {
        ...process.env,
        CAPYAGENT_TEST_SECRET: 'must-not-leak',
        OPENAI_API_KEY: 'sk-must-not-leak',
      },
      broker: makeBroker({
        decide: async (input) => {
          const attemptId = await pool.reserveWorkerAttempt(
            input.worker.agentId,
            { requestId: `model-${input.worker.agentId}`, stepId: 'step-1' },
            { maxInputTokens: 100, maxOutputTokens: 20 },
            modelOutcome.modelVersion,
          );
          attemptsByWorker.set(input.worker.agentId, attemptId);
          await pool.settleWorkerAttempt(input.worker.agentId, attemptId, {
            purpose: 'act',
            modelVersion: 'stub-model',
            status: 'ok',
            usage: {
              inputTokens: 50,
              outputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              inputRelation: 'exclusive',
            },
            cost: { amount: 0.01, currency: 'USD', source: 'provider' },
            durationMs: 2,
          });
          const childA = input.worker.role === 'investigate';
          return {
            kind: 'done',
            summary: childA ? 'child A saw alpha' : 'child B saw beta',
            evidenceRefs: childA
              ? [{ traceId: 'trace-child-a', stepId: 'a-1' }]
              : [{ traceId: 'trace-child-b', stepId: 'b-1' }],
            unresolved: [],
          };
        },
      }),
    });
    const [workerA, workerB] = await Promise.all([
      pool.spawnAgent(spawnRequest({ workspace: layout.workspace, role: 'investigate' })),
      pool.spawnAgent(spawnRequest({ workspace: layout.workspace, role: 'verify' })),
    ]);
    const resultA = await pool.joinAgent(workerA.agentId);
    const resultB = await pool.joinAgent(workerB.agentId);
    assert.equal(resultA.status, 'completed');
    assert.equal(resultB.status, 'completed');
    assert.notEqual(workerA.traceId, workerB.traceId);
    assert.equal(workerA.parentTraceId, workerB.parentTraceId);
    assert.equal(resultA.evidenceRefs[0]?.traceId, 'trace-child-a');
    assert.ok(resultA.attemptIds.includes(attemptsByWorker.get(workerA.agentId) ?? ''));

    // Env is sanitized and each child runs in its own working directory.
    assert.equal(specs.length, 2);
    const cwds = new Set<string>();
    for (const spec of specs) {
      assert.equal(spec.env.CAPYAGENT_TEST_SECRET, undefined);
      assert.equal(spec.env.OPENAI_API_KEY, undefined);
      assert.ok(typeof spec.env.PATH === 'string');
      assert.ok(!Object.keys(spec.env).some((key) => /API_KEY|SECRET|TOKEN|PASSWORD/i.test(key)));
      const info = await stat(spec.cwd);
      assert.equal(info.isDirectory(), true);
      cwds.add(spec.cwd);
    }
    assert.equal(cwds.size, 2);
    assert.ok([...cwds].every((cwd) => cwd.includes(path.join('.capyagent', 'workers'))));

    // One output slot has one merge writer; competing evidence is returned for
    // parent review and the first claim is never overwritten.
    const firstClaim = pool.submitOutputClaim(workerA.agentId, {
      outputKey: 'report/summary.md',
      summary: 'alpha summary',
      evidenceRefs: resultA.evidenceRefs,
    });
    assert.equal(firstClaim.accepted, true);
    const conflictClaim = pool.submitOutputClaim(workerB.agentId, {
      outputKey: 'report/summary.md',
      summary: 'beta summary',
      evidenceRefs: resultB.evidenceRefs,
    });
    assert.equal(conflictClaim.accepted, false);
    if (!conflictClaim.accepted) {
      assert.equal(conflictClaim.code, 'conflict');
      assert.equal(conflictClaim.requiresParentReview, true);
      assert.equal(conflictClaim.conflicts.length, 2);
      assert.deepEqual(conflictClaim.conflicts.map((claim) => claim.summary).sort(), [
        'alpha summary',
        'beta summary',
      ]);
    }
    assert.throws(
      () => pool.claimMergeWriter(workerB.agentId, 'report/summary.md'),
      (error: unknown) =>
        (error as { code?: string }).code === ERROR.CONTRACT_PARAM_INVALID &&
        (error as { detail?: string }).detail === 'output_merge_writer_exists',
    );

    const summaryClaim = pool.recordParentSummaryClaim({
      statement: 'Combined child evidence: alpha and beta conflict on summary wording',
      childAgentIds: [workerA.agentId, workerB.agentId],
      evidenceRefs: [...resultA.evidenceRefs, ...resultB.evidenceRefs],
      outputKey: 'report/summary.md',
    });
    assert.equal(summaryClaim.agentId, PARENT_ID);
    assert.equal(summaryClaim.status, 'conflict_reviewed');
    assert.equal(summaryClaim.conflicts.length, 2);
    assert.deepEqual(summaryClaim.traceIds.sort(), [workerA.traceId, workerB.traceId].sort());
    assert.ok(summaryClaim.attemptIds.includes(attemptsByWorker.get(workerA.agentId) ?? ''));
    assert.ok(summaryClaim.attemptIds.includes(attemptsByWorker.get(workerB.agentId) ?? ''));

    // A summary cannot cite evidence that did not come from its children.
    assert.throws(
      () =>
        pool.recordParentSummaryClaim({
          statement: 'invented evidence',
          childAgentIds: [workerA.agentId],
          evidenceRefs: [{ traceId: 'not-from-child', stepId: 'x' }],
        }),
      (error: unknown) => (error as { code?: string }).code === ERROR.AUTHORIZATION_REQUIRED,
    );

    const tree = pool.tree();
    assert.equal(tree.schemaVersion, 1);
    assert.equal(tree.activeWorkers, 0);
    assert.equal(tree.lateEffects, 0);
    assert.equal(tree.workers.length, 2);
    assert.deepEqual(tree.workers.map((node) => node.role).sort(), ['investigate', 'verify']);
    for (const node of tree.workers) {
      assert.equal(node.status, 'completed');
      assert.equal(node.cost.tokensUsed, 70);
      assert.equal(node.cost.costUsd, 0.01);
      assert.equal(node.parentTraceId, workerA.parentTraceId);
    }
    assert.equal(tree.parentSummaryClaims.length, 1);
    assert.equal(tree.outputClaims.length, 2);

    const trace = pool.traceEvents();
    const childSpawns = trace.filter((event) => event.type === 'worker.spawned');
    assert.equal(childSpawns.length, 2);
    for (const event of childSpawns) {
      assert.equal(event.parentAgentId, PARENT_ID);
      assert.equal(event.parentTraceId, workerA.parentTraceId);
      assert.equal(event.traceId, `${event.parentTraceId}/${event.agentId}`);
    }
    const parentClaimEvents = trace.filter(
      (event) =>
        event.type === 'worker.claim.recorded' && event.claim.claimId === summaryClaim.claimId,
    );
    assert.equal(parentClaimEvents.length, 1);
  } finally {
    await rm(layout.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('cli worker pool forks the shared trusted worker entry and validates its result', async () => {
  const layout = await tempLayout();
  try {
    await writeFile(path.join(layout.workspace, 'report.txt'), 'ok\n', 'utf8');
    const ledger = await openLedger(layout.runDir);
    const pool = createCliWorkerPool({
      runId: RUN_ID,
      parentAgentId: PARENT_ID,
      parentScope: parentScope(layout.workspace),
      parentTools: PARENT_TOOLS,
      parentWindows: PARENT_WINDOWS,
      ledger,
      workerWorkspaceRoot: layout.workspace,
      broker: makeBroker({
        decide: async () => ({
          kind: 'done',
          summary: 'cli worker completed',
          evidenceRefs: [{ traceId: 'cli-trace', stepId: 'cli-1' }],
          unresolved: [],
        }),
      }),
    });
    const ref = await pool.spawnAgent(spawnRequest({ workspace: layout.workspace }));
    const result = await pool.joinAgent(ref.agentId);
    assert.equal(result.status, 'completed');
    assert.equal(result.summary, 'cli worker completed');
    assert.equal(result.evidenceRefs.length, 1);
    const tree = pool.tree();
    assert.equal(tree.workers[0]?.summary, 'cli worker completed');
    assert.equal(pool.activeWorkers, 0);
  } finally {
    await rm(layout.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
