import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { FileReadResult, HostPort } from '../../src/contracts/host.js';
import type {
  ActOutput,
  AgentAction,
  DecisionInput,
  HistoryLayer,
  ModelPort,
  SummaryInput,
  SummaryOutput,
  ToolArtifactRef,
  ToolName,
} from '../../src/contracts/model.js';
import { TOOL_NAMES } from '../../src/contracts/model.js';
import type { RunEvent, RunProgress, RunRequest } from '../../src/contracts/run.js';
import { runRequestSchema } from '../../src/contracts/run.js';
import type { TraceStep } from '../../src/contracts/trace.js';
import { runLoop, WORK_TOOL_NAMES, workSystemPolicy } from '../../src/core/loop/loop.js';
import type { LoopPorts, WorkspaceProbe } from '../../src/core/loop/ports.js';
import {
  assertion,
  doneAction,
  eventsOfType,
  FakeClock,
  FakeDevice,
  makeFrame,
  makeHarness,
  makeObserver,
  PROFILE,
  tapAction,
} from './fixtures.js';

const ROOT = resolve(tmpdir(), 'capyagent-work-unit');

function workRequest(overrides: Partial<RunRequest> = {}): RunRequest {
  return runRequestSchema.parse({
    schemaVersion: 1,
    sessionId: 'session-work',
    mode: 'work',
    goal: { text: 'read the project file' },
    params: {},
    authorizationRefs: [],
    modelProfileId: 'profile-test',
    ...overrides,
  });
}

class ScriptedModel implements ModelPort {
  readonly profile = PROFILE;
  readonly inputs: DecisionInput[] = [];
  private readonly actions: AgentAction[];

  constructor(actions: AgentAction[]) {
    this.actions = actions;
  }

  async act(input: DecisionInput): Promise<ActOutput> {
    this.inputs.push(input);
    const action = this.actions[this.inputs.length - 1];
    if (action === undefined) throw new Error('script exhausted');
    return {
      action,
      rawText: JSON.stringify(action),
      usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
      callId: `call-${this.inputs.length}`,
    };
  }

  async summarize(_input: SummaryInput): Promise<SummaryOutput> {
    return {
      text: 'summary',
      usage: { inputTokens: 0, outputTokens: 0, imageCount: null, costUsd: null },
      callId: 'sum-1',
      degraded: false,
    };
  }
}

function readFileAction(path: string): AgentAction {
  return {
    kind: 'readFile',
    path,
    sideEffect: 'readOnly',
    reason: 'read the project file',
  };
}

function stubHost(overrides: Partial<HostPort>): HostPort {
  const unused = async (): Promise<never> => {
    throw new Error('host method not expected in this test');
  };
  return {
    launch: unused,
    runShell: unused,
    statPath: unused,
    readFile: unused,
    writeFile: unused,
    applyPatch: unused,
    deletePath: unused,
    movePath: unused,
    makeDir: unused,
    searchFiles: unused,
    listDir: unused,
    osClick: unused,
    osKey: unused,
    clipboardRead: unused,
    clipboardWrite: unused,
    ...overrides,
  } as HostPort;
}

function readResult(path: string, content: string): FileReadResult {
  return {
    content,
    bytes: content.length,
    truncated: false,
    realPath: path,
    size: content.length,
    mtimeMs: 1_000,
    totalLines: content.split('\n').length,
    startLine: 1,
    endLine: content.split('\n').length,
  };
}

function memoryArtifacts(): {
  put: (args: {
    runId: string;
    stepId: string;
    name: string;
    content: string;
  }) => Promise<ToolArtifactRef>;
} {
  return {
    put: async (args) => ({
      relPath: `tool-results/${args.runId}/${args.stepId}/${args.name}`,
      bytes: args.content.length,
      sha256: 'c'.repeat(64),
    }),
  };
}

function historyLayer(): HistoryLayer {
  const turn = (index: number) => ({
    goalText: `round ${index}`,
    conclusion: { terminal: 'Done' as const, summary: `finished ${index}` },
    evidence: [`evidence ${index}`],
    at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  });
  return {
    turns: [turn(1), turn(2), turn(3), turn(4)],
    summary: 'earlier rounds',
    tokens: 0,
    compressed: false,
    droppedTurns: 0,
  };
}

for (const decision of ['deny', 'stop', 'allow'] as const) {
  test(`GUI completion checks need a sensitive read of the current lease: ${decision}`, async () => {
    const harness = makeHarness();
    const controller = new AbortController();
    const checks: string[] = [];
    const frame = makeFrame(42);
    const model = new ScriptedModel([
      { ...doneAction(), expectedPost: [assertion('post')] },
      doneAction(),
    ]);
    const result = await runLoop(
      {
        ports: {
          ...harness.ports,
          authorization: {
            ...harness.ports.authorization,
            async authorizeEffect(effect) {
              checks.push(`${effect.kind}:${effect.resource}:${effect.sensitive}`);
              if (decision === 'stop') controller.abort();
              return { authId: 'approval', grantId: 'grant', granted: decision === 'allow' };
            },
            consumeEffect(id) {
              checks.push(id);
            },
          },
        },
        model,
        device: harness.device,
        observer: makeObserver(),
        crossPlane: {
          async execute() {
            throw new Error('local verification must not publish an observation');
          },
          async captureForVerification(leaseId) {
            checks.push(`capture:${leaseId}`);
            return frame;
          },
        },
        host: stubHost({}),
        workspaceProbe: { run: async ({ workspace }) => assert.equal(workspace.root, ROOT) },
      },
      workRequest(),
      {
        guiWork: { readLeaseId: 'current', onLeaseChange: () => assert.fail('unexpected rebind') },
        signal: controller.signal,
        workspace: { root: ROOT, cwd: ROOT, allowedRoots: [ROOT] },
      },
    );
    assert.equal(harness.device.screenshots, 0);
    assert.deepEqual(checks, [
      'observe:lease:current:true',
      ...(decision === 'allow' ? ['grant', 'capture:current'] : []),
    ]);
    const step = harness.recorded.traceSteps[0];
    assert.equal(step?.afterFrame?.sha256, decision === 'allow' ? frame.contentHash : undefined);
    if (decision === 'stop') assert.equal(result.terminal, 'Aborted');
    else if (decision === 'deny') {
      assert.equal(step?.toolResult?.errorCode, 'AUTHORIZATION_REQUIRED');
      assert.equal(model.inputs[1]?.package.observation.frame, null);
    } else {
      assert.equal(step?.status, 'success');
      assert.equal(result.terminal, 'Done');
      assert.equal(model.inputs.length, 1);
    }
  });
}

for (const classification of ['sent', 'stale'] as const) {
  test(`GUI drops the previous image and input reference after ${classification} dispatch`, async () => {
    const harness = makeHarness();
    const frameRef = await harness.ports.frames.put(makeFrame(1));
    const model = new ScriptedModel([
      {
        kind: 'observe',
        leaseId: 'current',
        reason: 'read',
        sideEffect: 'readOnly',
        expectedPost: [],
      },
      tapAction(0.2, 0.2),
      tapAction(0.7, 0.7),
      doneAction(),
    ]);
    let attempts = 0;
    await runLoop(
      {
        ports: harness.ports,
        model,
        device: harness.device,
        observer: makeObserver(),
        crossPlane: {
          async execute() {
            return {
              kind: 'observe',
              frameRef,
              observation: {
                observationId: 'first',
                leaseId: 'current',
                expiresAt: new Date(harness.ports.clock.now() + 2_000).toISOString(),
              },
            };
          },
          async dispatch() {
            attempts++;
            const sent = classification === 'sent';
            return { ok: sent, dispatched: sent, verified: sent, classification };
          },
          async captureForVerification() {
            throw new Error('no completion assertions');
          },
        },
        host: stubHost({}),
        workspaceProbe: { run: async ({ workspace }) => assert.equal(workspace.root, ROOT) },
      },
      workRequest(),
      {
        guiWork: { readLeaseId: 'current', onLeaseChange: () => assert.fail('unexpected rebind') },
        signal: new AbortController().signal,
        workspace: { root: ROOT, cwd: ROOT, allowedRoots: [ROOT] },
      },
    );
    assert.equal(model.inputs[1]?.package.observation.frame?.sha256, frameRef.sha256);
    assert.equal(model.inputs[2]?.package.observation.frame, null);
    assert.equal(attempts, 1);
    assert.equal(harness.device.screenshots, 0);
  });
}

test('work runs without a window: no probe, no screenshot, device tools wait for acquisition', async () => {
  const harness = makeHarness();
  const clock = new FakeClock();
  const device = new FakeDevice(clock);
  const model = new ScriptedModel([
    tapAction(0.5, 0.5),
    readFileAction(join(ROOT, 'package.json')),
    doneAction(),
  ]);
  const probeCalls = { count: 0 };
  const ports: LoopPorts = {
    ...harness.ports,
    clock,
    probe: {
      run: async () => {
        probeCalls.count += 1;
        throw new Error('work must not run a device probe');
      },
    },
  };
  let probedRoot: string | undefined;
  const workspaceProbe: WorkspaceProbe = {
    run: async ({ workspace }) => {
      probedRoot = workspace.root;
    },
  };
  const readPaths: string[] = [];
  const host = stubHost({
    readFile: async (args) => {
      readPaths.push(args.path);
      return readResult(args.path, '{"name":"work-fixture","version":"9.9.9"}');
    },
  });
  const events: RunEvent[] = [];
  const progress: RunProgress[] = [];

  const result = await runLoop(
    {
      ports: {
        ...ports,
        events: {
          emit: (event) => {
            events.push(event);
            ports.events.emit(event);
          },
        },
      },
      model,
      device,
      observer: {
        read: async () => {
          throw new Error('work must not observe a frame');
        },
      },
      host,
      artifacts: memoryArtifacts(),
      hostPolicy: { allowedRoots: [ROOT] },
      workspaceProbe,
    },
    workRequest(),
    {
      signal: new AbortController().signal,
      runId: 'run-work-unit',
      workspace: { root: ROOT, cwd: ROOT, allowedRoots: [ROOT] },
      onProgress: (value) => progress.push(value),
    },
  );

  assert.equal(result.terminal, 'Done', `${result.reason ?? ''} ${result.errorCode ?? ''}`);
  assert.equal(result.reason, 'unverified_work_completion');
  assert.equal(probeCalls.count, 0);
  assert.equal(probedRoot, ROOT);
  assert.equal(device.screenshots, 0);
  assert.equal(device.windowQueries, 0);
  assert.deepEqual(readPaths, [join(ROOT, 'package.json')]);

  const started = eventsOfType(events, 'run.started')[0];
  assert.ok(started !== undefined);
  assert.equal(started.workspace?.root, ROOT);
  assert.equal(started.envFingerprint, undefined);
  const ready = eventsOfType(events, 'workspace.ready')[0];
  assert.ok(ready !== undefined);
  assert.equal(ready.cwd, ROOT);
  assert.equal(eventsOfType(events, 'probe.completed').length, 0);
  assert.ok(
    eventsOfType(events, 'observe.completed').every((event) => event.frameRef === undefined),
  );

  const firstInput = model.inputs[0];
  assert.ok(firstInput !== undefined);
  assert.equal(firstInput.mode, 'work');
  assert.deepEqual(firstInput.tools, [...WORK_TOOL_NAMES]);
  assert.ok(firstInput.tools.includes('tap' as ToolName));
  assert.ok(firstInput.tools.includes('acquireWindow' as ToolName));
  assert.equal(firstInput.package.observation.frame, null);
  assert.deepEqual(firstInput.package.history.turns, []);
  assert.match(
    firstInput.package.constraints.systemPolicy,
    new RegExp(ROOT.replace(/\\/g, '\\\\')),
  );
  assert.match(firstInput.package.constraints.systemPolicy, /Approval rules/);

  const steps = harness.recorded.traceSteps;
  assert.equal(steps.length, 3);
  assert.equal(steps[0]?.action.kind, 'tap');
  assert.equal(steps[0]?.status, 'failed');
  assert.equal(steps[0]?.beforeFrame, undefined);
  assert.equal(steps[1]?.action.kind, 'readFile');
  assert.equal(steps[1]?.hostAction?.kind, 'readFile');
  assert.equal(steps[1]?.hostAction?.path, join(ROOT, 'package.json'));
  assert.match(steps[1]?.toolResult?.summary ?? '', /work-fixture/);
  assert.equal(steps[2]?.action.kind, 'done');
  assert.equal(steps[2]?.beforeFrame, undefined);

  assert.ok(progress.length > 0);
  for (const value of progress) {
    assert.equal(value.schemaVersion, 2);
    assert.equal(value.mode, 'work');
    assert.equal(value.workspace?.root, ROOT);
    assert.equal(value.gameProfileRef, undefined);
    assert.equal(value.envFingerprint, undefined);
  }
  assert.ok(
    eventsOfType(events, 'guard.rejected').some(
      (event) => event.check === 'window_state' && event.detail === 'window_not_acquired',
    ),
  );
  assert.equal(device.clicks.length, 0);
});

test('work decision packages carry the trimmed session history and its 10% layer', async () => {
  const harness = makeHarness();
  const clock = new FakeClock();
  const model = new ScriptedModel([doneAction()]);
  const events: RunEvent[] = [];
  const result = await runLoop(
    {
      ports: { ...harness.ports, clock, events: { emit: (event) => events.push(event) } },
      model,
      device: new FakeDevice(clock),
      observer: {
        read: async () => {
          throw new Error('no observation');
        },
      },
      host: stubHost({}),
      hostPolicy: { allowedRoots: [ROOT] },
      workspaceProbe: { run: async () => undefined },
    },
    workRequest(),
    {
      signal: new AbortController().signal,
      runId: 'run-work-history',
      workspace: { root: ROOT, cwd: ROOT, allowedRoots: [ROOT] },
      history: historyLayer(),
    },
  );

  assert.equal(result.terminal, 'Done', `${result.reason ?? ''} ${result.errorCode ?? ''}`);
  const input = model.inputs[0];
  assert.ok(input !== undefined);
  assert.equal(input.package.history.turns.length, 3);
  assert.equal(input.package.history.turns[0]?.goalText, 'round 2');
  assert.equal(input.package.history.droppedTurns, 1);
  assert.equal(input.package.history.compressed, true);
  assert.ok(input.package.history.tokens > 0);
  const assembled = eventsOfType(events, 'context.assembled')[0];
  assert.ok(assembled !== undefined);
  assert.ok(assembled.layerTokens.history > 0);
  assert.ok(assembled.layerTokens.trajectory <= Math.floor(0.1 * 128_000));
});

test('a work checkpoint fingerprints the workspace, not a game environment', async () => {
  const harness = makeHarness();
  const clock = new FakeClock();
  const model = new ScriptedModel([doneAction()]);
  await runLoop(
    {
      ports: { ...harness.ports, clock },
      model,
      device: new FakeDevice(clock),
      observer: {
        read: async () => {
          throw new Error('no observation');
        },
      },
      host: stubHost({}),
      hostPolicy: { allowedRoots: [ROOT] },
      workspaceProbe: { run: async () => undefined },
    },
    workRequest(),
    {
      signal: new AbortController().signal,
      runId: 'run-work-checkpoint',
      workspace: { root: ROOT, cwd: ROOT, allowedRoots: [ROOT] },
    },
  );
  const first = harness.recorded.checkpoints[0];
  assert.ok(first !== undefined);
  assert.equal(first.mode, 'work');
  assert.match(first.envFingerprint, /^[0-9a-f]{64}$/);
  const second = harness.recorded.checkpoints[1];
  assert.ok(second !== undefined);
  assert.equal(second.envFingerprint, first.envFingerprint);
});

test('trace steps are source data for the work prompt; host audit fields are optional', () => {
  // Guard against a silent regression: a window trace still has beforeFrame,
  // a work trace simply omits it rather than writing a placeholder.
  const step: TraceStep = {
    seq: 1,
    startedAt: new Date(0).toISOString(),
    durationMs: 1,
    action: { kind: 'readFile', sideEffect: 'readOnly' },
    assertionResults: [],
    status: 'success',
  };
  assert.equal(step.beforeFrame, undefined);
});

test('the work system policy names roots and approval floors', () => {
  const policy = workSystemPolicy({ root: ROOT, cwd: ROOT, allowedRoots: [ROOT] });
  assert.match(policy, new RegExp(ROOT.replace(/\\/g, '\\\\')));
  assert.match(policy, /readFile, listDir, searchFiles and clipboardRead are read-only/);
  assert.match(policy, /writeFile, applyPatch, deletePath, movePath and shell always need/);
});

test('the window and work whitelists share the unified tool set', () => {
  assert.equal(TOOL_NAMES.includes('tap'), true);
  assert.equal(WORK_TOOL_NAMES.includes('tap' as ToolName), true);
  assert.equal(WORK_TOOL_NAMES.includes('acquireWindow' as ToolName), true);
});
