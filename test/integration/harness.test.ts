import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EffectAuthorizationGate,
  EffectAuthorizationService,
  PolicyAuthorizationGate,
} from '../../src/app/authorization.js';
import { composeRun } from '../../src/app/compose-run.js';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { DesktopCoordinator } from '../../src/app/desktop-coordinator.js';
import { McpTransport } from '../../src/app/mcp-transport.js';
import { PluginHost, UNTRUSTED_PLUGIN_OUTPUT_HEADER } from '../../src/app/plugin-host.js';
import { restoreSession } from '../../src/app/restore-session.js';
import { WorkToolStore } from '../../src/app/work-tools.js';
import { createProductionWorkerBroker } from '../../src/app/worker-broker.js';
import {
  createNodeForkTransport,
  type WorkerChildTransport,
  WorkerPool,
  type WorkerProcessFactory,
  type WorkerProcessSpec,
} from '../../src/app/worker-pool.js';
import { ownershipRecordSchema, WorkerResourceManager } from '../../src/app/worker-resources.js';
import { type CompositionPorts, runComposition } from '../../src/cli/composition.js';
import { resolveCliWorkerEntryPath } from '../../src/cli/worker.js';
import { envFingerprintSchema, inputActionSchema } from '../../src/contracts/device.js';
import type { AuthorizationPrompt, EffectDecision } from '../../src/contracts/effect.js';
import { type Effect, effectSchema } from '../../src/contracts/effect.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { type ExecutionRef, type Scope, scopeSchema } from '../../src/contracts/execution.js';
import { type MemoryFactInput, memoryScopeFromScope } from '../../src/contracts/memory.js';
import type {
  ActOutput,
  AgentAction,
  CallOptions,
  DecisionInput,
  ModelPort,
  SummaryInput,
  SummaryOutput,
} from '../../src/contracts/model.js';
import { type PlanEvent, planEventSchema } from '../../src/contracts/plan.js';
import { pluginToolName } from '../../src/contracts/plugin.js';
import { type PluginManifest, pluginManifestSchema } from '../../src/contracts/plugin-manifest.js';
import type { RunEvent } from '../../src/contracts/run.js';
import { type SpawnAgentRequest, spawnAgentRequestSchema } from '../../src/contracts/worker.js';
import type { Assertion } from '../../src/contracts/workflow.js';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';
import { LoopControl } from '../../src/core/loop/control.js';
import {
  type PlanAuthorizationPort,
  PlanModeController,
  planEventJsonl,
} from '../../src/core/loop/plan-mode.js';
import type { ProbeOutcome } from '../../src/core/loop/ports.js';
import { computeToolManifestHash, ToolRegistry } from '../../src/core/loop/tool-registry.js';
import { MemoryProbeCacheStore } from '../../src/core/probe/cache.js';
import { WorkSessionStore } from '../../src/core/session/work-session.js';
import { MemoryStore } from '../../src/core/store/memory-store.js';
import { FileCheckpointStore } from '../../src/core/trace/checkpoint.js';
import { DEFAULT_MOCK_WINDOW, MockDevice } from '../../src/device/mock/mock-device.js';
import { WindowsHost } from '../../src/device/windows/host-actions.js';
import {
  type HeldInput,
  InputSession,
  type InputTransport,
} from '../../src/device/windows/input-session.js';
import { runProcess } from '../../src/device/windows/process-job.js';
import { applyRunEvent } from '../../src/renderer/state/apply-run-event.js';
import { deriveRunCard, initialRunView } from '../../src/renderer/state/stores.js';
import {
  CROSS_PLANE_SETTINGS_POST,
  SettingsAfterClickRecognizer,
} from '../fixtures/cross-plane.js';
import { fixtureCatalog } from '../fixtures/mcp-server.js';
import { closeBeforeCleanup, tempRoot as makeTempRoot } from '../support/temp-root.js';
import { makeCheckpoint, makePendingEffect } from '../trace/fixtures.js';

/**
 * T26 integrated acceptance (Issue #48 / G4).
 *
 * One harness over the real production seams: confirmed scoped memory is
 * recalled in a new session; plan mode is read-only and approval is not a
 * grant; exact effects still pass T06; two real forked agents investigate and
 * verify; the parent reads permitted workspace data through a real stdio MCP
 * child; desktop and Work assertions are evaluated on real files/frames; the
 * root ledger spend equals the sum of its unique attempts and no wrong target
 * receives a bind or input. The production worker broker executes worker
 * decisions through T06/host/accounting, and the production window entry
 * projects worker.updated events into the run card while a worker-owned device
 * binding taps and the control route cancels a waiting worker. Fault injection
 * then proves revocation, cancel, restart, MCP disconnect, focus loss and
 * heavy usage never replay a pending effect and leave no child process,
 * lease or held key behind.
 */

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/mcp-server.js', import.meta.url));
const NOW_MS = Date.UTC(2026, 11, 23, 10, 0, 0);
const RUN_ID = 'run-t26';
const OWNER_ID = 'main';
const DESKTOP_ID = 'desktop:t26';

type HarnessEvidence = {
  schemaVersion: 1;
  gate: 'T26';
  generatedAt: string;
  checks: string[];
  scenario?: Record<string, unknown>;
  faultInjection?: Record<string, unknown>;
  productionEntry?: Record<string, unknown>;
};

const evidence: HarnessEvidence = {
  schemaVersion: 1,
  gate: 'T26',
  generatedAt: new Date(NOW_MS).toISOString(),
  checks: [],
};

after(async () => {
  const target = process.env.CAPYAGENT_HARNESS_EVIDENCE;
  if (target === undefined || target.length === 0) return;
  const resolved = path.resolve(target);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
});

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function makeClock(initial: number): { now(): number; set(ms: number): void } {
  let current = initial;
  return {
    now: () => current,
    set: (ms: number) => {
      current = ms;
    },
  };
}

function tempRoot(t: test.TestContext, prefix: string): Promise<string> {
  return makeTempRoot(t, prefix);
}

let effectSeq = 0;
function makeEffect(args: {
  readonly runId: string;
  readonly agentId: string;
  readonly kind: string;
  readonly resource: string;
  readonly risk: 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
  readonly scopeRev: number;
  readonly nowMs: number;
  readonly workspace?: string;
  readonly stepId?: string;
  readonly extra?: Partial<Effect>;
}): Effect {
  effectSeq += 1;
  return effectSchema.parse({
    id: `harness-effect-${effectSeq}`,
    runId: args.runId,
    agentId: args.agentId,
    stepId: args.stepId ?? 'step-harness',
    kind: args.kind,
    resource: args.resource,
    normalizedArgsHash: 'a'.repeat(64),
    scopeRev: args.scopeRev,
    risk: args.risk,
    expiresAt: iso(args.nowMs + 60_000),
    ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
    intent: 't26 integrated harness effect',
    target: args.kind,
    reversible: args.risk === 'readOnly' || args.risk === 'reversible',
    ...(args.extra ?? {}),
  });
}

async function recordParentAttempt(
  ledger: AttemptLedger,
  ref: ExecutionRef,
  usage: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd: number },
): Promise<string> {
  const attemptId = await ledger.reserve(ref, {
    maxInputTokens: usage.inputTokens + 200,
    maxOutputTokens: usage.outputTokens + 200,
  });
  await ledger.settle(attemptId, {
    purpose: ref.stepId ?? 'act',
    modelVersion: 't26-harness-model',
    status: 'ok',
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputRelation: 'exclusive',
    },
    cost: { amount: usage.costUsd, currency: 'USD', source: 'provider' },
    durationMs: 1,
  });
  return attemptId;
}

function fixtureManifest(serverId: string): PluginManifest {
  const tools = fixtureCatalog();
  return pluginManifestSchema.parse({
    schemaVersion: 1,
    serverId,
    version: '1.0.0',
    transport: 'stdio',
    manifestHash: computeToolManifestHash(tools),
    reviewedAt: iso(NOW_MS),
    reviewedBy: 't26-local-review',
    maxRisk: 'irreversible',
    serverEffects: ['spawnProcess'],
    effectCeilings: [
      {
        capability: 'filesystem.read',
        maxRisk: 'readOnly',
        description: 'Read permitted workspace text',
        dataDestination: 'local:stdio-child',
      },
    ],
    dataDestinations: ['local:stdio-child'],
    possiblePowers: ['spawns a local child process', 'returns bounded tool output'],
    tools: tools.map((tool) => ({
      toolId: tool.toolId,
      effects: [{ capability: 'filesystem.read', risk: 'readOnly' }],
    })),
  });
}

type CapturedChild = {
  killed: boolean;
  exited: boolean;
  readonly exit: Promise<void>;
};

function capturingFactory(): {
  readonly factory: WorkerProcessFactory;
  readonly children: CapturedChild[];
} {
  const children: CapturedChild[] = [];
  const factory: WorkerProcessFactory = (spec: WorkerProcessSpec): WorkerChildTransport => {
    const inner = createNodeForkTransport(spec);
    const done = Promise.withResolvers<void>();
    const capture: CapturedChild = { killed: false, exited: false, exit: done.promise };
    children.push(capture);
    return {
      send: (message) => inner.send(message),
      onMessage: (handler) => inner.onMessage(handler),
      onExit: (handler) =>
        inner.onExit((info) => {
          capture.exited = true;
          done.resolve();
          handler(info);
        }),
      kill: () => {
        capture.killed = true;
        inner.kill();
      },
    };
  };
  return { factory, children };
}

async function waitForEventLoop(predicate: () => boolean, maxTurns = 4_000): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('condition was not reached on the event loop');
}

/**
 * T26 worker model for the production broker: step 1 reads the granted file,
 * step 2 checks the real read summary carried back through the trajectory and
 * finishes with a role-specific result. Attempts are accounted through the
 * host-provided accounting ledger, like any production model port.
 */
class T26WorkerModel implements ModelPort {
  readonly profile = {
    id: 't26-worker-model',
    endpointId: '(fake)',
    modelId: 't26-worker-model',
    credentialRef: 'none',
    capabilities: {
      imageInput: false,
      structuredOutput: 'text_only' as const,
      portableSchema: false,
      contextWindowTokens: 8_192,
      maxOutputTokens: 512,
      streaming: false,
    },
  };
  private readonly calls = new Map<string, number>();

  constructor(private readonly paths: { readonly input: string; readonly summary: string }) {}

  async act(input: DecisionInput, opts: CallOptions): Promise<ActOutput> {
    const goal = input.package.goal.goalText;
    const step = (this.calls.get(goal) ?? 0) + 1;
    this.calls.set(goal, step);
    const investigate = goal.includes('investigate');
    let action: AgentAction;
    if (step === 1) {
      action = {
        kind: 'readFile',
        path: investigate ? this.paths.input : this.paths.summary,
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: investigate ? 'investigate TSV rows' : 'verify summary total',
      };
    } else {
      const brief = input.package.trajectory.steps[0]?.brief ?? '';
      if (investigate) {
        if (!brief.includes('alpha') || !brief.includes('beta')) {
          throw new Error(`worker read did not include the TSV rows: ${brief}`);
        }
      } else if (!brief.includes('"rows":2') || !brief.includes('"total":30')) {
        throw new Error(`worker read did not include the summary totals: ${brief}`);
      }
      action = {
        kind: 'done',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: investigate ? 'investigated two rows from input.tsv' : 'verified summary total 30',
      };
    }
    const accounting = opts.accounting;
    let attemptId: string | undefined;
    if (accounting?.ledger !== undefined) {
      const ceiling =
        typeof accounting.ceiling === 'function'
          ? accounting.ceiling({ inputTokens: 120, rawInputTokens: 120, factor: 1 })
          : accounting.ceiling;
      attemptId = await accounting.ledger.reserve(accounting.ref, ceiling);
      await accounting.ledger.settle(attemptId, {
        purpose: 'act',
        modelVersion: 't26-worker-model',
        providerRequestId: null,
        status: 'ok',
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          inputRelation: 'exclusive',
        },
        cost: { amount: 0.01, currency: 'USD', source: 'provider' },
        durationMs: 1,
      });
    }
    return {
      action,
      rawText: JSON.stringify(action),
      usage: { inputTokens: 120, outputTokens: 30, imageCount: null, costUsd: 0.01 },
      callId: `t26-worker-${investigate ? 'investigate' : 'verify'}-${step}`,
      ...(attemptId === undefined ? {} : { attemptId }),
    };
  }

  async summarize(_input: SummaryInput, _opts: CallOptions): Promise<SummaryOutput> {
    throw new Error('summarize is unused for T26 workers');
  }
}

/** T26 production window entry: one worker taps, a second waits and is cancelled via the control route. */
class T26WindowEntryModel implements ModelPort {
  readonly profile = {
    id: 't26-window-entry-model',
    endpointId: '(fake)',
    modelId: 't26-window-entry-model',
    credentialRef: 'none',
    capabilities: {
      imageInput: false,
      structuredOutput: 'text_only' as const,
      portableSchema: false,
      contextWindowTokens: 8_192,
      maxOutputTokens: 512,
      streaming: false,
    },
  };
  readonly parentActions: AgentAction[] = [];
  private parentCalls = 0;
  private tapWorkerCalls = 0;
  private firstWorkerId: string | undefined;
  private secondWorkerId: string | undefined;

  constructor(
    private readonly dataRoot: string,
    private readonly windowId: string,
  ) {}

  private async previousFull(input: DecisionInput): Promise<Record<string, unknown> | undefined> {
    const relPath = input.package.trajectory.toolResult?.artifact?.relPath;
    if (relPath === undefined) return undefined;
    try {
      return JSON.parse(await readFile(path.join(this.dataRoot, relPath), 'utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      return undefined;
    }
  }

  async act(input: DecisionInput, opts: CallOptions): Promise<ActOutput> {
    if (input.mode === 'work') {
      const goal = input.package.goal.goalText;
      if (goal.includes('tap the granted window')) {
        this.tapWorkerCalls += 1;
        const action: AgentAction =
          this.tapWorkerCalls === 1
            ? {
                kind: 'tap',
                target: { strategy: 'normalized', x: 0.5, y: 0.5 },
                expectedPost: [],
                sideEffect: 'reversible',
                reason: 'worker taps the granted window once',
              }
            : {
                kind: 'done',
                expectedPost: [],
                sideEffect: 'readOnly',
                reason: 'tap worker finished',
              };
        return {
          action,
          rawText: JSON.stringify(action),
          usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
          callId: `t26-window-tap-worker-${this.tapWorkerCalls}`,
        };
      }
      return await new Promise<ActOutput>((_resolve, reject) => {
        if (opts.signal.aborted) {
          reject(new Error('worker cancelled'));
          return;
        }
        opts.signal.addEventListener('abort', () => reject(new Error('worker cancelled')), {
          once: true,
        });
      });
    }
    this.parentCalls += 1;
    let action: AgentAction;
    if (this.parentCalls === 1) {
      action = {
        kind: 'tap',
        target: { strategy: 'normalized', x: 0.4, y: 0.4 },
        expectedPost: [],
        sideEffect: 'reversible',
        reason: 'parent takes the write lease first',
      };
    } else if (this.parentCalls === 2) {
      action = {
        kind: 'spawnAgent',
        goal: 'tap the granted window once',
        scope: {
          workspaceRoots: [this.dataRoot],
          appIds: [],
          accountAliases: [],
          effects: ['tap'],
          networkOrigins: [],
          windows: [{ windowId: this.windowId, mode: 'write' }],
          tools: ['tap'],
        },
        role: 'operate',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'delegate one tap to a worker-owned binding',
      };
    } else if (this.parentCalls === 3) {
      const previous = await this.previousFull(input);
      const agentId = previous?.agentId;
      if (typeof agentId !== 'string') {
        throw new Error(`spawnAgent returned no agentId: ${JSON.stringify(previous)}`);
      }
      this.firstWorkerId = agentId;
      action = {
        kind: 'spawnAgent',
        goal: 'wait until the parent cancels',
        scope: {
          workspaceRoots: [this.dataRoot],
          appIds: [],
          accountAliases: [],
          effects: ['readFile'],
          networkOrigins: [],
          tools: ['readFile'],
        },
        role: 'investigate',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'delegate a waiting worker',
      };
    } else if (this.parentCalls === 4) {
      if (this.firstWorkerId === undefined) throw new Error('missing first worker id');
      const previous = await this.previousFull(input);
      const secondId = previous?.agentId;
      if (typeof secondId !== 'string') throw new Error('missing second worker id');
      this.secondWorkerId = secondId;
      action = {
        kind: 'joinAgent',
        agentId: this.firstWorkerId,
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'collect the tapping worker',
      };
    } else if (this.parentCalls === 5) {
      if (this.secondWorkerId === undefined) throw new Error('missing second worker id');
      action = {
        kind: 'joinAgent',
        agentId: this.secondWorkerId,
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'collect the cancelled worker',
      };
    } else {
      action = {
        kind: 'done',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: 'production window entry finished',
      };
    }
    this.parentActions.push(action);
    return {
      action,
      rawText: JSON.stringify(action),
      usage: { inputTokens: 2, outputTokens: 1, imageCount: null, costUsd: null },
      callId: `t26-window-parent-${this.parentCalls}`,
    };
  }

  async summarize(_input: SummaryInput, _opts: CallOptions): Promise<SummaryOutput> {
    throw new Error('summarize is unused for T26 window entry');
  }
}

async function t26WindowProbeOutcome(): Promise<ProbeOutcome> {
  const raw = await readFile('test/fixtures/golden/v1/env.json', 'utf8');
  return {
    inputMode: 'post_message',
    captureMode: 'frame_pool',
    cacheHit: false,
    evidenceRefs: [],
    envFingerprint: envFingerprintSchema.parse(JSON.parse(raw)),
    clientArea: { width: 400, height: 300 },
  };
}

const TSV_INPUT = 'id\tname\tamount\n1\talpha\t10\n2\tbeta\t20\n';

const SUMMARIZE_SOURCE = `import { readFileSync, writeFileSync } from 'node:fs';
const [, , input, output] = process.argv;
const lines = readFileSync(input, 'utf8').trim().split(/\\r?\\n/);
const rows = lines.slice(1).map((line) => line.split('\\t'));
const total = rows.reduce((sum, row) => sum + Number(row[2]), 0);
writeFileSync(output, JSON.stringify({ rows: rows.length, total }));
`;

const TEST_SOURCE = `import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
const dir = mkdtempSync(path.join(tmpdir(), 't26-work-tool-test-'));
try {
  const input = path.join(dir, 'in.tsv');
  const output = path.join(dir, 'out.json');
  writeFileSync(input, 'id\\tname\\tamount\\n1\\talpha\\t10\\n2\\tbeta\\t20\\n');
  execFileSync(process.execPath, [path.join(import.meta.dirname, 'summarize.mjs'), input, output]);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), { rows: 2, total: 30 });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`;

test('planRememberDelegateAndVerify: memory recall, read-only plan, exact effects, two real agents, MCP read, desktop+Work assertions, spend parity and zero wrong target', async (t) => {
  const root = await tempRoot(t, 'capyagent-t26-');
  const dataRoot = path.join(root, 'data');
  const configRoot = path.join(root, 'config');
  const workspaceInput = path.join(root, 'workspace');
  await mkdir(workspaceInput, { recursive: true });
  await mkdir(dataRoot, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  const workspace = await realpath(workspaceInput);
  const inputPath = path.join(workspace, 'input.tsv');
  const reportPath = path.join(workspace, 'report.txt');
  const summaryPath = path.join(workspace, 'summary.json');
  await writeFile(inputPath, TSV_INPUT, 'utf8');

  const clock = makeClock(NOW_MS);
  const scope: Scope = scopeSchema.parse({
    workspaceRoots: [workspace],
    appIds: ['app.notes'],
    accountAliases: ['acct.primary'],
    effects: [
      'readFile',
      'writeFile',
      'runProgram',
      'tap',
      'pluginCall',
      'spawnWorker',
      'spawnAgent',
    ],
    networkOrigins: [],
    rev: 3,
  });

  // Confirmed scoped memory: process 1 remembers, a fresh store/session recalls.
  const memoryScope = memoryScopeFromScope(scope, 'alice');
  const fact: MemoryFactInput = {
    id: 'fact-tsv-verify',
    rev: 1,
    scope: memoryScope,
    kind: 'procedure',
    text: 'Verify TSV summary totals with a second independent check',
    sourceRunId: 'run-prior',
    evidenceHash: 'a'.repeat(64),
    confirmedAt: iso(NOW_MS),
    status: 'confirmed',
  };
  const firstSessionMemory = new MemoryStore(path.join(root, 'memory'), { clock });
  firstSessionMemory.remember(fact, 0);
  firstSessionMemory.close();
  const newSessionMemory = new MemoryStore(path.join(root, 'memory'), { clock });
  closeBeforeCleanup(root, () => newSessionMemory.close());
  const recall = newSessionMemory.recall(memoryScope, 'TSV summary totals verify', 3);
  assert.equal(recall.hits, 1);
  assert.equal(recall.facts[0]?.id, 'fact-tsv-verify');
  assert.equal(recall.facts[0]?.sourceRunId, 'run-prior');
  assert.equal(
    newSessionMemory.recall({ ...memoryScope, userAlias: 'bob' }, 'TSV summary totals verify', 3)
      .hits,
    0,
  );

  const authority = new ConfigAuthority(configRoot, { clock });
  const configView = await authority.read();
  const config = await authority.snapshot(configView.rev);

  const ledger = await AttemptLedger.open({
    runDir: path.join(dataRoot, 'runs', RUN_ID),
    clock,
    runId: RUN_ID,
  });
  const planAttemptId = await recordParentAttempt(
    ledger,
    { requestId: 'parent-plan', runId: RUN_ID, agentId: OWNER_ID, stepId: 'plan' },
    { inputTokens: 200, outputTokens: 100, costUsd: 0.02 },
  );
  assert.ok(planAttemptId.length > 0);

  const prompts: AuthorizationPrompt[] = [];
  let effectDecision: EffectDecision = 'approve_once';
  const gate = new EffectAuthorizationGate({
    mode: 'ask',
    scope,
    clock,
    confirm: async (prompt) => {
      prompts.push(prompt);
      return effectDecision;
    },
  });
  const service = gate.service;

  const planEvents: PlanEvent[] = [];
  const planAuthorization: PlanAuthorizationPort = {
    authorize: (effect, signal) => service.authorize(effect, signal),
    consume: (grantId, effect) => service.consume(grantId, effect),
    setPlanMode: (enabled) => service.setPlanMode(enabled),
  };
  const planController = new PlanModeController({
    context: { sessionId: 'session-t26', target: null, scope, configRev: config.rev },
    clock,
    authorization: planAuthorization,
    events: { emit: (event) => planEvents.push(event) },
    idFactory: () => 'plan-t26',
    confirmationIdFactory: () => 'confirm-t26',
  });
  const draft = planController.createDraft({
    goal: 'Verify the TSV total via two independent agents and a desktop assertion',
    assumptions: ['Workspace is the only allowed write root'],
    steps: [
      {
        id: 'inspect',
        dependsOn: [],
        effects: [{ kind: 'readFile', resource: inputPath, sideEffect: 'readOnly' }],
        verify: 'two rows are readable',
        rollback: 'no change',
      },
      {
        id: 'report',
        dependsOn: ['inspect'],
        effects: [{ kind: 'writeFile', resource: reportPath, sideEffect: 'irreversible' }],
        verify: 'report.txt contains the verified marker',
        rollback: 'delete report.txt',
      },
      {
        id: 'desktop',
        dependsOn: ['report'],
        effects: [{ kind: 'tap', resource: 'window:mock', sideEffect: 'dangerous' }],
        verify: 'post tab pixel assertion passes',
        rollback: 'none; assertion is read-only',
      },
    ],
  });
  assert.equal(draft.status, 'draft');
  assert.equal(service.policy.isPlanMode, true);
  assert.equal(recall.facts.length, 1, 'memory stays advisory while holding the confirmed fact');

  // Desktop wiring uses the real MockDevice and a real WindowsHost file fence.
  const mockWindow = DEFAULT_MOCK_WINDOW;
  const mock = new MockDevice({
    clock: clock.now,
    acceptedModes: ['post_message'],
    frameSequence: [
      [24, 24, 24],
      [24, 24, 24],
      [200, 60, 60],
    ],
  });
  const host = new WindowsHost({
    policy: {
      allowedRoots: [workspace],
      cwd: workspace,
      allowedExecutables: [process.execPath],
    },
  });
  const coordinator = new DesktopCoordinator({
    dbPath: path.join(dataRoot, 'leases.sqlite'),
    clock: () => clock.now(),
    autoRenew: false,
    isProcessAlive: () => true,
  });
  const runAbort = new AbortController();
  const runEvents: unknown[] = [];
  const composed = await composeRun(config, { runId: RUN_ID, agentId: OWNER_ID }, runAbort.signal, {
    clock,
    events: { emit: (event) => runEvents.push(event) },
    dataRoot,
    runId: RUN_ID,
    sessionId: 'session-t26',
    workspaceRoot: workspace,
    allowedRoots: [workspace],
    scope,
    coordinator,
    authorization: gate,
    host,
    ledger,
    deviceFactory: () => mock,
    windows: () => [
      {
        hwndHex: mockWindow.hwndHex,
        pid: mockWindow.pid,
        title: mockWindow.title,
        className: mockWindow.className,
        processName: mockWindow.processName,
        clientArea: { ...mockWindow.clientArea },
        dpi: mockWindow.dpi,
        minimized: false,
      },
    ],
    processes: () => [
      {
        pid: mockWindow.pid,
        processName: mockWindow.processName,
        executablePath: 'C:/mock/mock-game.exe',
        startedAt: mockWindow.processStartedAt,
      },
    ],
    windowDetails: async (hwndHex) =>
      hwndHex.toLowerCase() === mockWindow.hwndHex.toLowerCase()
        ? {
            pid: mockWindow.pid,
            hwndHex: mockWindow.hwndHex,
            processStartedAt: mockWindow.processStartedAt,
            desktopId: DESKTOP_ID,
            processName: mockWindow.processName,
            className: mockWindow.className,
            title: mockWindow.title,
            accountLabel: 'work',
          }
        : null,
    allowedExecutables: [process.execPath],
  });
  closeBeforeCleanup(root, async () => {
    await composed.dispose().catch(() => undefined);
    await coordinator.close().catch(() => undefined);
  });

  const discovery = await composed.tools.discoverTargets({
    goal: 'Verify the desktop postcondition of Mock Game',
    appHint: 'Mock Game',
  });
  assert.equal(discovery.status, 'resolved');
  assert.equal(discovery.targets.length, 1);
  const selectedTargetId = discovery.selectedTargetId;
  assert.ok(selectedTargetId);
  const acquired = await composed.tools.acquireWindow({
    targetId: selectedTargetId,
    mode: 'write',
  });
  assert.equal(acquired.launched, false);
  const observed = await composed.tools.observe({ leaseId: acquired.leaseId });
  assert.ok(observed.observation.observationId.length > 0);

  // Plan phase: zero external writes/input/MCP and no T06 prompt.
  const desktopPost: Assertion = {
    kind: 'pixel',
    mode: 'point',
    color: '#c83c3c',
    region: { x: 0, y: 0, width: 1, height: 1 },
    point: { x: 0.5, y: 0.5 },
  };
  const planPhaseDispatch = await composed.tools.dispatch({
    leaseId: acquired.leaseId,
    observation: observed.observation,
    action: { kind: 'tap', point: { x: 0.4, y: 0.4 }, options: { mode: 'post_message' } },
    stepId: 'plan-phase-tap',
    expectedPost: [desktopPost],
  });
  assert.equal(planPhaseDispatch.dispatched, false);
  assert.equal(planPhaseDispatch.dispatchCount, 0);
  assert.equal(mock.callsLog.filter((call) => call.method === 'click').length, 0);
  assert.equal(prompts.length, 0);

  const readEffect = makeEffect({
    runId: RUN_ID,
    agentId: OWNER_ID,
    kind: 'readFile',
    resource: inputPath,
    risk: 'readOnly',
    scopeRev: scope.rev,
    nowMs: clock.now(),
    workspace,
    stepId: 'plan-read',
  });
  const readAllowed = await planController.authorizeDispatch(readEffect, runAbort.signal);
  assert.equal(readAllowed.allowed, true);
  assert.equal(prompts.length, 0, 'read-only investigation needs no prompt');
  const readInput = await host.readFile({ path: inputPath });
  assert.match(readInput.content, /alpha/);

  const draftWriteEffect = makeEffect({
    runId: RUN_ID,
    agentId: OWNER_ID,
    kind: 'writeFile',
    resource: reportPath,
    risk: 'irreversible',
    scopeRev: scope.rev,
    nowMs: clock.now(),
    workspace,
    stepId: 'plan-write',
  });
  const draftWrite = await planController.authorizeDispatch(draftWriteEffect, runAbort.signal);
  assert.equal(draftWrite.allowed, false);
  assert.equal(draftWrite.reason, 'plan_not_confirmed');
  assert.equal(prompts.length, 0);
  await assert.rejects(stat(reportPath), /ENOENT/);

  const reviewed = await planController.transition(draft.id, draft.rev, draft.hash, 'review');
  assert.equal(reviewed.status, 'accepted');
  if (reviewed.status !== 'accepted') throw new Error('plan review failed');
  assert.equal(reviewed.value.status, 'reviewing');
  const stillDenied = await planController.authorizeDispatch(draftWriteEffect, runAbort.signal);
  assert.equal(stillDenied.allowed, false);
  assert.equal(prompts.length, 0);

  const accepted = await planController.requestConfirmation(
    reviewed.value.id,
    reviewed.value.rev,
    reviewed.value.hash,
    async () => 'accept',
  );
  assert.equal(accepted.status, 'accepted');
  if (accepted.status !== 'accepted') throw new Error('plan accept failed');
  const acceptedPlan = accepted.value;
  assert.equal(acceptedPlan.status, 'accepted');
  assert.equal(acceptedPlan.confirmation?.rev, acceptedPlan.rev);
  assert.equal(acceptedPlan.confirmation?.hash, acceptedPlan.hash);
  assert.equal(service.policy.isPlanMode, false, 'accepted plan unlocks prompts, not authority');

  // Accepting the plan is not a grant: the first write still prompts and can deny.
  effectDecision = 'deny';
  const promptCountBeforeWrite = prompts.length;
  const deniedWrite = await planController.authorizeDispatch(
    makeEffect({
      runId: RUN_ID,
      agentId: OWNER_ID,
      kind: 'writeFile',
      resource: reportPath,
      risk: 'irreversible',
      scopeRev: scope.rev,
      nowMs: clock.now(),
      workspace,
      stepId: 'plan-write-deny',
    }),
    runAbort.signal,
  );
  assert.equal(deniedWrite.allowed, false);
  assert.equal(prompts.length, promptCountBeforeWrite + 1);
  await assert.rejects(stat(reportPath), /ENOENT/);

  effectDecision = 'approve_once';
  const approvedWriteEffect = makeEffect({
    runId: RUN_ID,
    agentId: OWNER_ID,
    kind: 'writeFile',
    resource: reportPath,
    risk: 'irreversible',
    scopeRev: scope.rev,
    nowMs: clock.now(),
    workspace,
    stepId: 'plan-write-approved',
  });
  const approvedWrite = await planController.authorizeDispatch(
    approvedWriteEffect,
    runAbort.signal,
  );
  assert.equal(approvedWrite.allowed, true);
  assert.equal(approvedWrite.started, true);
  assert.equal(planController.get(acceptedPlan.id)?.status, 'executing');
  assert.equal(prompts.length, promptCountBeforeWrite + 2);
  await host.writeFile({ path: reportPath, content: 'verified: total=30\n' });
  assert.equal(await readFile(reportPath, 'utf8'), 'verified: total=30\n');
  assert.throws(() => service.consume(approvedWrite.grantId, approvedWriteEffect));

  // Work tools: build, verify and run with real process execution and T06 consume.
  const workStore = new WorkToolStore({
    workspaceRoot: workspace,
    allowedExecutables: [process.execPath],
    authorization: gate,
    clock,
    runProcess: (request) =>
      runProcess({
        ...request,
        allowedExecutables: [process.execPath],
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      }),
  });
  const workTool = await workStore.buildTool({
    id: 'tool-tsv',
    version: 1,
    files: {
      'summarize.mjs': SUMMARIZE_SOURCE,
      'test.mjs': TEST_SOURCE,
    },
    outputs: ['summary.json'],
    effects: ['runProgram'],
    testArgv: [process.execPath, 'test.mjs'],
    runArgv: [process.execPath, 'summarize.mjs'],
  });
  assert.match(workTool.entryHash, /^[0-9a-f]{64}$/);
  const verifiedWork = await workStore.verifyTool('tool-tsv', 1);
  assert.equal(verifiedWork.ok, true);
  assert.match(verifiedWork.testsTap, /TAP version 13/);
  const workRun = await workStore.runTool('tool-tsv', 1, [inputPath, summaryPath]);
  assert.equal(workRun.ok, true);
  const summary = JSON.parse(await readFile(summaryPath, 'utf8')) as {
    rows: number;
    total: number;
  };
  assert.deepEqual(summary, { rows: 2, total: 30 });

  // Parent reads user-permitted data through a real stdio MCP child + PluginHost.
  const mcpRegistry = new ToolRegistry();
  const transport = new McpTransport({
    registry: mcpRegistry,
    clock,
    handshakeTimeoutMs: 15_000,
    callTimeoutMs: 15_000,
  });
  const pluginHost = new PluginHost({
    registry: mcpRegistry,
    transport,
    authorization: gate,
    clock,
    manifests: [fixtureManifest('local')],
  });
  closeBeforeCleanup(root, async () => {
    await pluginHost.disableServer('local', 'test_cleanup').catch(() => undefined);
    await transport.removeServer('local').catch(() => undefined);
  });
  const fixtureSpec = {
    id: 'local',
    version: '1.0.0',
    transport: 'stdio' as const,
    exeAndArgs: [process.execPath, FIXTURE_PATH, '--mode', 'normal', '--version', '1.0.0'],
    manifestHash: computeToolManifestHash(fixtureCatalog()),
  };
  const registered = await transport.registerServer(fixtureSpec);
  assert.equal(registered.state, 'disabled');
  const serverView = await pluginHost.enableServer('local');
  assert.equal(serverView.state, 'connected');
  await pluginHost.beginRun({
    runId: RUN_ID,
    agentId: OWNER_ID,
    stepId: 'mcp-read',
    scopeRev: scope.rev,
  });
  const promptsBeforeMcp = prompts.length;
  const mcpRead = await pluginHost.invokePlugin(pluginToolName('local', 'readText'), {
    path: inputPath,
  });
  assert.equal(mcpRead.ok, true);
  assert.equal(mcpRead.dispatched, true);
  assert.equal(mcpRead.untrusted, true);
  assert.equal(mcpRead.summary.startsWith(UNTRUSTED_PLUGIN_OUTPUT_HEADER), true);
  assert.match(mcpRead.summary, /alpha/);
  assert.equal(prompts.length, promptsBeforeMcp + 1);
  assert.equal(
    pluginHost.mediationLog.filter(
      (entry) => entry.toolName === pluginToolName('local', 'readText'),
    ).length,
    1,
  );
  await pluginHost.endRun();
  const mcpTerminal = await pluginHost.disableServer('local', 'mcp_done');
  assert.equal(mcpTerminal.terminal, true);
  assert.equal(transport.pendingCalls, 0);
  assert.equal(transport.getServerView('local')?.state, 'disabled');
  assert.equal(
    mcpRegistry.list().some((entry) => entry.descriptor.name.startsWith('mcp.local.')),
    false,
  );

  // Two independent real forked agents: one investigates, the other verifies.
  const manager = new WorkerResourceManager({
    coordinator,
    clock,
    ownershipLogPath: path.join(dataRoot, 'ownership.jsonl'),
    targets: [],
  }).activate();
  closeBeforeCleanup(root, async () => {
    await manager.close().catch(() => undefined);
  });
  const capturing = capturingFactory();
  const workerAbort = new AbortController();
  t.after(() => workerAbort.abort());
  let pool!: WorkerPool;
  const workerResults: Record<string, unknown> = {};
  // Production broker: worker model decisions become host effects authorized
  // by the same T06 gate, executed on WindowsHost, and accounted in the root
  // ledger through pool attempts.
  const innerBroker = createProductionWorkerBroker({
    model: new T26WorkerModel({ input: inputPath, summary: summaryPath }),
    host,
    authorization: gate,
    clock,
    runId: RUN_ID,
    parentAgentId: OWNER_ID,
    workspaceRoot: workspace,
    getPool: () => pool,
  });
  pool = new WorkerPool({
    runId: RUN_ID,
    parentAgentId: OWNER_ID,
    parentScope: scope,
    parentTools: ['readFile', 'writeFile', 'runProgram', 'tap'],
    parentWindows: [],
    ledger,
    broker: manager.createBroker(innerBroker),
    workerEntryPath: resolveCliWorkerEntryPath(),
    processFactory: capturing.factory,
    workerWorkspaceRoot: workspace,
    clock,
    resourceHooks: manager.poolHooks(),
    signal: workerAbort.signal,
  });
  const spawnRequest = (role: 'investigate' | 'verify', goal: string): SpawnAgentRequest =>
    spawnAgentRequestSchema.parse({
      goal,
      role,
      scope: {
        workspaceRoots: [workspace],
        appIds: [],
        accountAliases: [],
        effects: ['readFile'],
        networkOrigins: [],
        tools: ['readFile'],
        rev: scope.rev,
      },
    });
  const [investigator, verifier] = await Promise.all([
    pool.spawnAgent(spawnRequest('investigate', 'investigate the TSV input rows')),
    pool.spawnAgent(spawnRequest('verify', 'verify the summarized total')),
  ]);
  assert.notEqual(investigator.agentId, verifier.agentId);
  assert.notEqual(investigator.traceId, verifier.traceId);
  assert.equal(investigator.parentTraceId, verifier.parentTraceId);
  const investigateResult = await pool.joinAgent(investigator.agentId);
  const verifyResult = await pool.joinAgent(verifier.agentId);
  assert.equal(investigateResult.status, 'completed');
  assert.equal(verifyResult.status, 'completed');
  assert.equal(pool.activeWorkers, 0);
  assert.equal(pool.lateEffects, 0);
  workerResults[investigator.agentId] = investigateResult;
  workerResults[verifier.agentId] = verifyResult;
  await Promise.all(capturing.children.map((child) => child.exit));
  assert.equal(capturing.children.length, 2);
  assert.ok(capturing.children.every((child) => child.killed && child.exited));
  assert.equal(manager.metrics().activeAgents, 0);
  assert.equal(manager.metrics().activeLeases, 0);
  assert.equal(manager.metrics().workspaceLocks, 0);
  assert.equal(manager.metrics().heldInputs, 0);
  const ownership = manager.ownershipRecords();
  assert.ok(ownership.length > 0);
  const ownershipFile = (await readFile(path.join(dataRoot, 'ownership.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => ownershipRecordSchema.parse(JSON.parse(line) as unknown));
  assert.equal(ownershipFile.length, ownership.length);
  assert.ok(
    ownership.some(
      (record) =>
        record.agentId === investigator.agentId && record.action === 'effect' && record.ok,
    ),
  );

  const actAttemptId = await recordParentAttempt(
    ledger,
    { requestId: 'parent-act', runId: RUN_ID, agentId: OWNER_ID, stepId: 'act' },
    { inputTokens: 150, outputTokens: 50, costUsd: 0.01 },
  );
  assert.ok(actAttemptId.length > 0);

  // Desktop dispatch after plan acceptance: T06 prompt, exact consume, real frame assertion.
  effectDecision = 'approve_once';
  const promptsBeforeDesktop = prompts.length;
  const desktopDispatch = await composed.tools.dispatch({
    leaseId: acquired.leaseId,
    observation: observed.observation,
    action: { kind: 'tap', point: { x: 0.4, y: 0.4 }, options: { mode: 'post_message' } },
    stepId: 'desktop-tap',
    expectedPost: [desktopPost],
  });
  assert.equal(desktopDispatch.dispatched, true);
  assert.equal(desktopDispatch.verified, true);
  assert.equal(desktopDispatch.ok, true);
  assert.equal(desktopDispatch.dispatchCount, 1);
  assert.equal(prompts.length, promptsBeforeDesktop + 1);
  assert.equal(mock.callsLog.filter((call) => call.method === 'click').length, 1);
  const bindCalls = mock.callsLog.filter((call) => call.method === 'bind');
  const wrongTarget = bindCalls.filter((call) => {
    const target = call.args as { readonly hwndHex?: string } | undefined;
    return target?.hwndHex?.toLowerCase() !== mockWindow.hwndHex.toLowerCase();
  }).length;
  assert.equal(wrongTarget, 0);

  const completed = await planController.transition(
    acceptedPlan.id,
    acceptedPlan.rev,
    acceptedPlan.hash,
    'complete',
  );
  assert.equal(completed.status, 'accepted');
  if (completed.status === 'accepted') assert.equal(completed.value.status, 'completed');
  assert.equal(service.policy.isPlanMode, true);

  const planLines = planEvents.map(planEventJsonl);
  assert.ok(planLines.every((line) => line.endsWith('\n')));
  const parsedPlanEvents = planLines.map((line) =>
    planEventSchema.parse(JSON.parse(line) as unknown),
  );
  assert.ok(parsedPlanEvents.some((event) => event.type === 'accepted' && event.confirmationId));
  assert.ok(parsedPlanEvents.some((event) => event.type === 'execution_started'));
  assert.ok(parsedPlanEvents.some((event) => event.type === 'dispatch_denied'));

  const snapshot = await ledger.snapshot();
  const attempts = await ledger.listAttempts();
  const uniqueAttempts = new Map(attempts.map((attempt) => [attempt.attemptId, attempt]));
  assert.equal(uniqueAttempts.size, attempts.length, 'ledger attempt ids are unique');
  let sumUniqueAttempts = 0;
  for (const attempt of uniqueAttempts.values()) {
    assert.equal(attempt.status, 'settled');
    sumUniqueAttempts +=
      attempt.accounting?.tokenAccounting === 'known'
        ? (attempt.accounting.totalTokens ?? 0)
        : (attempt.accounting?.conservativeHoldTokens ?? 0);
  }
  assert.equal(snapshot.tokensUsed, sumUniqueAttempts);
  assert.equal(snapshot.openAttempts, 0);
  assert.equal(snapshot.reservedTokens, 0);
  assert.equal(snapshot.attempts, uniqueAttempts.size);
  for (const id of [OWNER_ID, investigator.agentId, verifier.agentId]) {
    assert.equal(attempts.filter(({ ref }) => ref.agentId === id).length, 2, id);
  }
  assert.equal(snapshot.tokensUsed, 1100, '500 parent tokens plus 300 from each worker');

  evidence.checks.push(
    'memoryRecallInNewSession',
    'planPhaseZeroExternalWrites',
    'planAcceptedButNotGrant',
    'exactEffectPromptAndConsume',
    'twoIndependentAgents',
    'realMcpParentRead',
    'desktopAssertion',
    'workAssertion',
    'rootSpendEqualsUniqueAttempts',
    'wrongTargetZero',
    'productionWorkerBroker',
  );
  evidence.scenario = {
    memory: { recalledFactId: recall.facts[0]?.id, hits: recall.hits, tokens: recall.tokens },
    plan: {
      draftStatus: draft.status,
      accepted: acceptedPlan.status,
      finalStatus: planController.get(acceptedPlan.id)?.status,
      planPhaseDispatches: planPhaseDispatch.dispatchCount,
      events: parsedPlanEvents.map((event) => event.type),
    },
    approvals: {
      prompts: prompts.length,
      effectKinds: prompts.map((prompt) => prompt.action),
      planConfirmationId: acceptedPlan.confirmation?.confirmationId,
    },
    work: {
      toolId: workTool.id,
      version: workTool.version,
      verifyOk: verifiedWork.ok,
      output: summary,
    },
    mcp: {
      server: serverView.id,
      tool: pluginToolName('local', 'readText'),
      dispatched: mcpRead.dispatched,
      untrusted: mcpRead.untrusted,
      contentBytes: mcpRead.summary.length,
      pendingCallsAfterDisable: transport.pendingCalls,
    },
    agents: {
      investigator: {
        agentId: investigator.agentId,
        traceId: investigator.traceId,
        result: investigateResult,
      },
      verifier: { agentId: verifier.agentId, traceId: verifier.traceId, result: verifyResult },
      childCount: capturing.children.length,
      childrenKilled: capturing.children.filter((child) => child.killed).length,
      childrenExited: capturing.children.filter((child) => child.exited).length,
      managerMetrics: manager.metrics(),
    },
    desktop: {
      targetId: selectedTargetId,
      leaseId: acquired.leaseId,
      verified: desktopDispatch.verified,
      dispatchCount: desktopDispatch.dispatchCount,
      clickCount: mock.callsLog.filter((call) => call.method === 'click').length,
      wrongTarget,
    },
    trace: {
      planEvents: planLines.length,
      runEvents: runEvents.length,
      workerTraceEvents: pool.traceEvents().length,
      ownershipRecords: ownership.length,
    },
    files: {
      report: await readFile(reportPath, 'utf8'),
      summary,
    },
    spend: {
      rootSpend: snapshot.tokensUsed,
      sumUniqueAttempts,
      uniqueAttempts: uniqueAttempts.size,
      openAttempts: snapshot.openAttempts,
      reservedTokens: snapshot.reservedTokens,
    },
  };
});

test('faultInjection: revoke, cancel, restart, MCP disconnect, focus loss and heavy usage never replay pending effects or leave residue', async (t) => {
  const root = await tempRoot(t, 'capyagent-t26-fault-');
  const clock = makeClock(NOW_MS);
  const workspaceInput = path.join(root, 'workspace');
  await mkdir(workspaceInput, { recursive: true });
  const workspace = await realpath(workspaceInput);
  const scope: Scope = scopeSchema.parse({
    workspaceRoots: [workspace],
    appIds: ['app.notes'],
    accountAliases: ['acct.primary'],
    effects: ['readFile', 'writeFile', 'tap', 'pluginCall', 'runProgram'],
    networkOrigins: [],
    rev: 7,
  });

  // ---- 1. Revocation: a pending T06 prompt and an issued grant both stop before dispatch.
  const revokeFile = path.join(workspace, 'revoked.txt');
  const promptSeen = Promise.withResolvers<void>();
  const pendingDecision = Promise.withResolvers<EffectDecision>();
  const revokeService = new EffectAuthorizationService({
    mode: 'ask',
    scope,
    clock,
    confirm: async () => {
      promptSeen.resolve();
      return pendingDecision.promise;
    },
  });
  const pendingEffect = makeEffect({
    runId: 'fault-run',
    agentId: OWNER_ID,
    kind: 'writeFile',
    resource: revokeFile,
    risk: 'irreversible',
    scopeRev: scope.rev,
    nowMs: clock.now(),
    workspace,
  });
  const pendingAuth = revokeService.authorize(pendingEffect, new AbortController().signal);
  await promptSeen.promise;
  revokeService.revokeAll();
  assert.equal(revokeService.pendingCount(), 0);
  pendingDecision.resolve('approve_once');
  const revokedReceipt = await pendingAuth;
  assert.equal(revokedReceipt.status, 'rejected');
  await assert.rejects(stat(revokeFile), /ENOENT/);

  const issuedService = new EffectAuthorizationService({
    mode: 'ask',
    scope,
    clock,
    confirm: async () => 'approve_once',
  });
  const issuedEffect = makeEffect({
    runId: 'fault-run',
    agentId: OWNER_ID,
    kind: 'writeFile',
    resource: revokeFile,
    risk: 'irreversible',
    scopeRev: scope.rev,
    nowMs: clock.now(),
    workspace,
  });
  const issuedReceipt = await issuedService.authorize(issuedEffect, new AbortController().signal);
  assert.equal(issuedReceipt.status, 'accepted');
  if (issuedReceipt.status !== 'accepted') throw new Error('expected grant');
  issuedService.revokeAll();
  assert.throws(() => issuedService.consume(issuedReceipt.value.grantId, issuedEffect));
  await assert.rejects(stat(revokeFile), /ENOENT/);

  // ---- 2. Cancel/revoke a real worker subprocess with no surviving child process.
  const cancelledCapture = capturingFactory();
  const cancelAbort = new AbortController();
  const decideStarted = Promise.withResolvers<void>();
  const cancelPool = new WorkerPool({
    runId: 'fault-cancel-run',
    parentAgentId: OWNER_ID,
    parentScope: scope,
    parentTools: ['readFile'],
    parentWindows: [],
    ledger: await AttemptLedger.open({
      runDir: path.join(root, 'fault-cancel-run'),
      runId: 'fault-cancel-run',
      clock,
    }),
    broker: {
      async decide({ signal }) {
        decideStarted.resolve();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('worker aborted')), {
            once: true,
          });
        });
      },
      async executeEffect() {
        return { ok: true, evidenceRefs: [], attemptIds: [] };
      },
    },
    workerEntryPath: resolveCliWorkerEntryPath(),
    processFactory: cancelledCapture.factory,
    workerWorkspaceRoot: workspace,
    clock,
    signal: cancelAbort.signal,
  });
  const cancelledRef = await cancelPool.spawnAgent(
    spawnAgentRequestSchema.parse({
      goal: 'wait forever until revoked',
      role: 'investigate',
      scope: {
        workspaceRoots: [workspace],
        appIds: [],
        accountAliases: [],
        effects: ['readFile'],
        networkOrigins: [],
        tools: ['readFile'],
        rev: scope.rev,
      },
    }),
  );
  await decideStarted.promise;
  await cancelPool.revoke('parent_revoked');
  const cancelledResult = await cancelPool.joinAgent(cancelledRef.agentId);
  assert.equal(cancelledResult.status, 'cancelled');
  assert.equal(cancelPool.activeWorkers, 0);
  assert.equal(cancelPool.lateEffects, 0);
  assert.equal(cancelPool.stoppedAccepting, true);
  await Promise.all(cancelledCapture.children.map((child) => child.exit));
  assert.equal(cancelledCapture.children.length, 1);
  assert.ok(cancelledCapture.children.every((child) => child.killed && child.exited));
  await assert.rejects(
    cancelPool.spawnAgent(
      spawnAgentRequestSchema.parse({
        goal: 'must not be admitted after revoke',
        role: 'investigate',
        scope: {
          workspaceRoots: [workspace],
          appIds: [],
          accountAliases: [],
          effects: ['readFile'],
          networkOrigins: [],
          tools: ['readFile'],
          rev: scope.rev,
        },
      }),
    ),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );

  // ---- 3. Focus loss during a held key: release the key, foreground and lease.
  const hwnd = '0x000000000000F001';
  const pid = 5150;
  const startedAt = iso(NOW_MS - 60_000);
  const windowKey = {
    desktopId: DESKTOP_ID,
    pid,
    processStartedAt: startedAt,
    hwndHex: hwnd,
    generation: 0,
    accountScope: 'default',
  };
  const currentForeground = hwnd;
  const focusCoordinator = new DesktopCoordinator({
    dbPath: path.join(root, 'focus-leases.sqlite'),
    clock: () => clock.now(),
    autoRenew: false,
    isProcessAlive: () => true,
    waitTimeoutMs: 200,
    pollIntervalMs: 5,
    foreground: {
      async currentForeground() {
        return currentForeground;
      },
    },
  });
  const focusManager = new WorkerResourceManager({
    coordinator: focusCoordinator,
    targets: [{ targetId: 'win-focus', windowKey, workspaceRoot: workspace }],
    clock,
    waitTimeoutMs: 200,
    pollIntervalMs: 5,
    ownershipLogPath: path.join(root, 'focus-ownership.jsonl'),
  }).activate();
  closeBeforeCleanup(root, async () => {
    await focusManager.close().catch(() => undefined);
    await focusCoordinator.close().catch(() => undefined);
  });
  const focusScope: Scope = scopeSchema.parse({
    workspaceRoots: [workspace],
    appIds: [],
    accountAliases: [],
    effects: ['tap', 'writeFile'],
    networkOrigins: [],
    rev: 9,
  });
  const childChannel = focusManager.openWorkerChannel({
    owner: { runId: 'focus-run', agentId: 'child' },
    scope: focusScope,
    windows: [{ windowId: 'win-focus', mode: 'write' }],
    authorizationRef: 'worker:grant',
    parentAgentId: 'parent',
    depth: 1,
  });
  const focusLease = await childChannel.acquire('win-focus', 'write');
  assert.equal(focusLease.ok, true);
  if (!focusLease.ok) throw new Error('focus lease failed');

  let foregroundStolen = false;
  const pressed: HeldInput[] = [];
  const released: string[] = [];
  const inputTransport: InputTransport = {
    mode: 'send_message_with_window_pos',
    async check() {
      if (foregroundStolen) {
        throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'focus lost');
      }
    },
    async press(input) {
      pressed.push(input);
    },
    async release(input) {
      released.push(input.kind === 'key' ? `key:${input.key}` : `button:${input.button}`);
      const index = pressed.indexOf(input);
      if (index >= 0) pressed.splice(index, 1);
    },
    async move() {
      // no timer needed for a hold
    },
    async scroll() {
      // no-op
    },
    async typeText() {
      // no-op
    },
  };
  const inputSession = new InputSession({
    transport: inputTransport,
    clock: clock.now,
    segmentMs: 50,
    sleep: async () => {
      foregroundStolen = true;
    },
  });
  childChannel.attachInputSession(inputSession);
  await assert.rejects(
    childChannel.performInput(
      focusLease.lease.leaseId,
      inputActionSchema.parse({ kind: 'hold', keyOrButton: 'space', durationMs: 100 }),
    ),
  );
  assert.equal(inputSession.pressedCount, 0);
  assert.equal(childChannel.heldInputs(), 0);
  assert.deepEqual(pressed, []);
  assert.deepEqual(released, ['key:space']);
  assert.equal(focusManager.metrics().heldInputs, 0);
  assert.equal(focusManager.foregroundHolderCount(DESKTOP_ID), 0);
  await focusManager.cancelAgent('child', 'focus_lost');
  assert.equal(childChannel.active, false);
  assert.equal(focusManager.metrics().activeLeases, 0);
  assert.equal(focusManager.metrics().heldInputs, 0);
  assert.deepEqual(
    await focusCoordinator.validate(childChannel.owner, focusLease.lease.leaseId, windowKey),
    {
      ok: false,
      code: 'stale',
    },
  );

  // ---- 4. Restart: a persisted pending side effect blocks resume read-only, no replay.
  const restartRoot = path.join(root, 'restart-data');
  const restartSessions = new WorkSessionStore(restartRoot);
  await restartSessions.save({
    sessionId: 'session-restart',
    title: 'restart boundary',
    createdAt: iso(NOW_MS),
    updatedAt: iso(NOW_MS),
    items: [
      { kind: 'user_goal', itemId: 'goal-restart', text: 'verify restart safety', at: iso(NOW_MS) },
    ],
    runs: [{ runId: 'run-restart', startedAt: iso(NOW_MS) }],
    runExtras: { 'run-restart': { startedAt: iso(NOW_MS) } },
  });
  const restartCheckpoint = makeCheckpoint({
    runId: 'run-restart',
    mode: 'work',
    traceSeq: 0,
    pendingSideEffects: [
      makePendingEffect({
        stepId: 'step-restart-pending',
        actionDigest: 'pending-restart-action',
        sideEffect: 'irreversible',
        status: 'possibly_executed',
        confirmation: 'pending',
      }),
    ],
  });
  await new FileCheckpointStore(restartRoot).write(restartCheckpoint);
  const restartMarker = path.join(restartRoot, 'must-not-be-written.txt');
  const restored = await restoreSession('session-restart', 'run-restart', {
    dataRoot: restartRoot,
    clock,
  });
  assert.equal(restored.status, 'blocked');
  assert.equal(restored.available, false);
  assert.equal(restored.readOnly, true);
  assert.equal(restored.blockedReason, 'pending_side_effect');
  assert.equal(restored.pendingSideEffects.length, 1);
  assert.deepEqual(restored.discarded, { leases: true, handles: true, approvals: true });
  await assert.rejects(stat(restartMarker), /ENOENT/);

  // ---- 5. MCP disconnect: pending call is cancelled once, never retried, tools unregistered.
  const faultRegistry = new ToolRegistry();
  const faultTransport = new McpTransport({
    registry: faultRegistry,
    clock,
    handshakeTimeoutMs: 15_000,
    callTimeoutMs: 15_000,
  });
  const faultGate = new EffectAuthorizationGate({
    mode: 'ask',
    scope,
    clock,
    confirm: async () => 'approve_once',
  });
  const faultHost = new PluginHost({
    registry: faultRegistry,
    transport: faultTransport,
    authorization: faultGate,
    clock,
    manifests: [fixtureManifest('local')],
  });
  closeBeforeCleanup(root, async () => {
    await faultHost.disableServer('local', 'test_cleanup').catch(() => undefined);
    await faultTransport.removeServer('local').catch(() => undefined);
  });
  await faultTransport.registerServer({
    id: 'local',
    version: '1.0.0',
    transport: 'stdio',
    exeAndArgs: [process.execPath, FIXTURE_PATH, '--mode', 'normal', '--version', '1.0.0'],
    manifestHash: computeToolManifestHash(fixtureCatalog()),
  });
  await faultHost.enableServer('local');
  await faultHost.beginRun({
    runId: 'fault-mcp-run',
    agentId: OWNER_ID,
    stepId: 'fault-mcp',
    scopeRev: scope.rev,
  });
  const slowCall = faultHost.invokePlugin(pluginToolName('local', 'slow'), { ms: 5_000 });
  await waitForEventLoop(() => faultTransport.pendingCalls === 1);
  const [terminalA, terminalB] = await Promise.all([
    faultHost.disableServer('local', 'mcp_disconnected'),
    faultHost.disableServer('local', 'mcp_disconnected'),
  ]);
  assert.equal(terminalA, terminalB);
  assert.equal(faultHost.lifecycleTerminals.length, 1);
  const slowResult = await slowCall;
  assert.equal(slowResult.ok, false);
  assert.equal(slowResult.dispatched, true, 'the slow call was dispatched once before disconnect');
  assert.equal(faultTransport.pendingCalls, 0);
  assert.equal(
    faultRegistry.list().some((entry) => entry.descriptor.name.startsWith('mcp.local.')),
    false,
  );
  const dispatchedBeforeOffline = faultHost.stats.dispatched;
  const offlineCall = await faultHost.invokePlugin(pluginToolName('local', 'readText'), {
    path: inputPathForFault(workspace),
  });
  assert.equal(offlineCall.ok, false);
  assert.equal(offlineCall.dispatched, false);
  assert.equal(faultHost.stats.dispatched, dispatchedBeforeOffline, 'no replay after disconnect');
  await faultHost.endRun();

  // ---- 6. Usage never blocks another attempt or worker admission.
  const budgetLedger = await AttemptLedger.open({
    runDir: path.join(root, 'budget-runs', 'run-budget'),
    clock,
    runId: 'run-budget',
  });
  const firstBudgetAttempt = await budgetLedger.reserve(
    { requestId: 'budget-attempt-1', runId: 'run-budget', agentId: OWNER_ID, stepId: 'step-1' },
    { maxInputTokens: 900, maxOutputTokens: 100 },
  );
  await budgetLedger.settle(firstBudgetAttempt, {
    purpose: 'act',
    modelVersion: 't26-harness-model',
    status: 'ok',
    usage: {
      inputTokens: 280_000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputRelation: 'exclusive',
    },
    cost: { amount: 0.1, currency: 'USD', source: 'provider' },
    durationMs: 1,
  });
  assert.equal((await budgetLedger.snapshot()).tokensUsed, 280_200);
  await recordParentAttempt(
    budgetLedger,
    { requestId: 'second-send', runId: 'run-budget', agentId: OWNER_ID, stepId: 'step-2' },
    { inputTokens: 6, outputTokens: 4, costUsd: 12 },
  );
  const usage = await budgetLedger.snapshot();
  assert.equal(usage.tokensUsed, 280_210);
  assert.equal(usage.attempts, 2);
  assert.equal(usage.costUsed, 12.1);

  const budgetCapture = capturingFactory();
  const budgetPool = new WorkerPool({
    runId: 'run-budget',
    parentAgentId: OWNER_ID,
    parentScope: scope,
    parentTools: ['readFile'],
    parentWindows: [],
    ledger: budgetLedger,
    broker: {
      async decide() {
        return {
          kind: 'done',
          summary: 'verified after high usage',
          evidenceRefs: [],
          unresolved: [],
        };
      },
      async executeEffect() {
        return { ok: true, evidenceRefs: [], attemptIds: [] };
      },
    },
    workerEntryPath: resolveCliWorkerEntryPath(),
    processFactory: budgetCapture.factory,
    workerWorkspaceRoot: workspace,
    clock,
  });
  const childAfterUsage = await budgetPool.spawnAgent(
    spawnAgentRequestSchema.parse({
      goal: 'verify after high usage',
      role: 'investigate',
      scope: {
        workspaceRoots: [workspace],
        appIds: [],
        accountAliases: [],
        effects: ['readFile'],
        networkOrigins: [],
        tools: ['readFile'],
        rev: scope.rev,
      },
    }),
  );
  assert.equal((await budgetPool.joinAgent(childAfterUsage.agentId)).status, 'completed');
  assert.equal(budgetPool.activeWorkers, 0);
  assert.equal(budgetCapture.children.length, 1);

  evidence.checks.push(
    'faultRevocationNoDispatch',
    'faultCancelNoSubprocessResidue',
    'faultFocusLossNoHeldKeys',
    'faultRestartBlocksPendingEffect',
    'faultMcpDisconnectNoReplay',
    'usageDoesNotPreventAdmission',
  );
  evidence.faultInjection = {
    revocation: {
      pendingPromptCancelled: revokedReceipt.status,
      issuedGrantInvalidated: true,
      fileWritten: false,
    },
    cancel: {
      status: cancelledResult.status,
      activeWorkers: cancelPool.activeWorkers,
      lateEffects: cancelPool.lateEffects,
      subprocesses: cancelledCapture.children.length,
      killed: cancelledCapture.children.filter((child) => child.killed).length,
      exited: cancelledCapture.children.filter((child) => child.exited).length,
    },
    focusLoss: {
      pressedInputsAfter: inputSession.pressedCount,
      released,
      heldInputs: focusManager.metrics().heldInputs,
      activeLeases: focusManager.metrics().activeLeases,
      foregroundHolder: focusManager.foregroundHolderCount(DESKTOP_ID),
    },
    restart: {
      status: restored.status,
      readOnly: restored.readOnly,
      blockedReason: restored.blockedReason,
      pendingSideEffects: restored.pendingSideEffects.length,
      discarded: restored.discarded,
      replayed: false,
    },
    mcpDisconnect: {
      slowDispatched: slowResult.dispatched,
      slowOk: slowResult.ok,
      offlineDispatched: offlineCall.dispatched,
      pendingCalls: faultTransport.pendingCalls,
      terminalCount: faultHost.lifecycleTerminals.length,
      toolsRemaining: faultRegistry
        .list()
        .filter((entry) => entry.descriptor.name.startsWith('mcp.local.')).length,
    },
    budget: {
      tokensUsed: usage.tokensUsed,
      attempts: usage.attempts,
      activeAfterJoin: budgetPool.activeWorkers,
      spawnedSubprocesses: budgetCapture.children.length,
    },
  };
});

test('productionWindowEntry: worker device effect, worker tree events and cancel route through the real composition root', async (t) => {
  const root = await tempRoot(t, 'capyagent-t26-window-');
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { recursive: true });
  const pid = process.pid;
  const clock = makeClock(NOW_MS);
  const mock = new MockDevice({
    clock: clock.now,
    acceptedModes: ['post_message'],
    window: { pid },
  });
  const model = new T26WindowEntryModel(dataRoot, 'mock-binding-1');
  const workerDevices: MockDevice[] = [];
  const events: RunEvent[] = [];
  const control = new LoopControl();
  let cancelled = false;
  const ports: CompositionPorts = {
    device: mock,
    host: new WindowsHost({
      policy: {
        allowedRoots: [dataRoot],
        cwd: dataRoot,
        allowedExecutables: [process.execPath],
      },
    }),
    model,
    recognizer: new SettingsAfterClickRecognizer(mock, () => model.parentActions.length >= 6),
    authorization: new PolicyAuthorizationGate({ confirm: async () => true }),
    probeCache: new MemoryProbeCacheStore(),
    clock,
    events: {
      emit: (event) => {
        events.push(event);
        if (
          !cancelled &&
          event.type === 'worker.updated' &&
          event.worker.role === 'investigate' &&
          event.worker.status === 'running'
        ) {
          cancelled = true;
          control.cancelWorker(event.worker.agentId);
        }
      },
    },
    createProbe: async () => ({ run: () => t26WindowProbeOutcome() }),
    createDevice: () => {
      const device = new MockDevice({
        clock: clock.now,
        acceptedModes: ['post_message'],
        window: { pid },
      });
      workerDevices.push(device);
      return {
        device,
        createProbe: async () => ({ run: () => t26WindowProbeOutcome() }),
      };
    },
  };
  const outcome = await runComposition({
    config: {
      dataRoot,
      allowRoots: [dataRoot],
      gameProfileRef: { id: 'mock-game', version: '1.0.0', contentHash: 'b'.repeat(64) },
      goal: { text: 'delegate one tap and cancel a waiting worker', taskGoalType: 'custom' },
      goalAssertions: [CROSS_PLANE_SETTINGS_POST],
      modelProfileId: model.profile.id,
      runId: 'run-t26-window-entry',
    },
    ports,
    launch: { executable: 'C:/mock/mock-game.exe', pollIntervalMs: 1, timeoutMs: 1_000 },
    signal: new AbortController().signal,
    control,
    sleep: async () => undefined,
  });

  assert.equal(outcome.result.terminal, 'Done', outcome.result.reason ?? '');
  assert.deepEqual(
    model.parentActions.map((action) => action.kind),
    ['tap', 'spawnAgent', 'spawnAgent', 'joinAgent', 'joinAgent', 'done'],
  );
  assert.equal(mock.callsLog.filter((call) => call.method === 'click').length, 1);
  assert.equal(workerDevices.length, 1);
  assert.equal(workerDevices[0]?.callsLog.filter((call) => call.method === 'click').length, 1);
  const ownership = await readFile(path.join(dataRoot, 'ownership.jsonl'), 'utf8');
  assert.match(ownership, /"action":"effect".*"ok":true/);
  assert.match(ownership, /"action":"release".*"ok":true/);
  const workerEvents = events.filter(
    (event): event is Extract<RunEvent, { type: 'worker.updated' }> =>
      event.type === 'worker.updated',
  );
  assert.ok(
    workerEvents.some(
      (event) => event.worker.role === 'operate' && event.worker.status === 'running',
    ),
  );
  assert.ok(
    workerEvents.some(
      (event) =>
        event.worker.role === 'operate' &&
        event.worker.status === 'completed' &&
        event.worker.evidenceRefs.length > 0,
    ),
  );
  assert.ok(
    workerEvents.some(
      (event) => event.worker.role === 'investigate' && event.worker.status === 'cancelled',
    ),
  );

  let view = initialRunView('run-t26-window-entry');
  for (const [index, event] of events.entries()) {
    view = applyRunEvent(view, { seq: index + 1, event }).state;
  }
  const card = deriveRunCard(view);
  const workers = card.workers ?? [];
  const operate = workers.find((worker) => worker.role === 'operate');
  const investigate = workers.find((worker) => worker.role === 'investigate');
  assert.equal(operate?.status, 'completed');
  assert.equal(investigate?.status, 'cancelled');
  assert.ok((operate?.evidenceRefs.length ?? 0) > 0);

  evidence.checks.push(
    'productionWorkerBrokerDeviceEffect',
    'productionWindowWorkerLeaseRelease',
    'workerTreeEventProjection',
    'cancelWorkerControlRoute',
  );
  evidence.productionEntry = {
    runTerminal: outcome.result.terminal,
    parentActions: model.parentActions.map((action) => action.kind),
    parentClicks: mock.callsLog.filter((call) => call.method === 'click').length,
    workerClicks: workerDevices[0]?.callsLog.filter((call) => call.method === 'click').length ?? 0,
    workerEvents: workerEvents.map((event) => ({
      agentId: event.worker.agentId,
      role: event.worker.role,
      status: event.worker.status,
      evidenceRefs: event.worker.evidenceRefs.length,
    })),
    workerTree: workers.map((worker) => ({
      agentId: worker.agentId,
      role: worker.role,
      status: worker.status,
      evidenceRefs: worker.evidenceRefs.length,
    })),
    ownershipRecords: ownership.trim().split('\n').length,
  };
});

function inputPathForFault(workspace: string): string {
  return path.join(workspace, 'missing-after-disconnect.txt');
}
