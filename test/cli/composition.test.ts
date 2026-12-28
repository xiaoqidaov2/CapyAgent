import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PolicyAuthorizationGate } from '../../src/app/authorization.js';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { createCredentialVault } from '../../src/app/credential-vault.js';
import { DeviceRuntimeProbe } from '../../src/app/probe.js';
import {
  buildRunRequest,
  type CompositionPorts,
  createCliPorts,
  createWorkPorts,
  type RunConfig,
  runComposition,
  runWorkComposition,
  runWorkflowReplayComposition,
  type WorkPorts,
} from '../../src/cli/composition.js';
import type {
  DeviceCapabilities,
  DevicePort,
  DragOptions,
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
import { envFingerprintSchema } from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { GameProfileRef, ProbeTarget } from '../../src/contracts/game.js';
import type { HostPort, LaunchResult } from '../../src/contracts/host.js';
import type {
  ActOutput,
  AgentAction,
  DecisionInput,
  ModelPort,
  SummaryInput,
  SummaryOutput,
} from '../../src/contracts/model.js';
import type {
  RecognitionImage,
  RecognitionRequest,
  RecognitionResult,
} from '../../src/contracts/recognition.js';
import type { RunEvent } from '../../src/contracts/run.js';
import { runCheckpointSchema } from '../../src/contracts/run.js';
import { skillManifestSchema } from '../../src/contracts/skill.js';
import type { Assertion } from '../../src/contracts/workflow.js';
import type { Clock, EventSink, ProbeOutcome } from '../../src/core/loop/ports.js';
import { MemoryProbeCacheStore } from '../../src/core/probe/cache.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { DEFAULT_MOCK_WINDOW, MockDevice } from '../../src/device/mock/mock-device.js';
import { PiModelPort } from '../../src/model/port.js';
import { createModelRuntime } from '../../src/model/runtime.js';
import {
  CROSS_PLANE_SETTINGS_POST,
  CrossPlaneScriptedModel,
  SettingsAfterClickRecognizer,
  SubagentScriptedModel,
  WindowWorkerScriptedModel,
} from '../fixtures/cross-plane.js';
import { clickStep, labelAssertion, makeWorkflow, WORKFLOW_REF } from '../workflow/support.js';

/**
 * 组合根端到端（Issue #25，`docs/HARNESS.md` §5 第 3 项）。
 *
 * 起点是「游戏没开」：假 HostPort 收到 launch 才让 Mock 设备的窗口出现；
 * 然后走真实代码路径——引导、绑定、探测、观察、决策（本机假端点回固定动作）、
 * 执行、验证、记录、结束。断言的是七步真的走完、模型真的被调用、checkpoint
 * 与 trace 真的落盘。
 */

const EXECUTABLE = 'C:/mock/mock-game.exe';
const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'b'.repeat(64),
};

const PROBE_TARGET: ProbeTarget = {
  description: 'open settings',
  point: { x: 0.4, y: 0.8 },
  expectChange: [
    {
      kind: 'ocr',
      mode: 'contains',
      text: 'Graphics',
      region: { x: 0, y: 0, width: 1, height: 0.35 },
      threshold: 0.6,
    },
  ],
  dangerousElementCheck: [],
  recover: { strategy: 'auto', timeoutMs: 5000 },
};

const SETTINGS_OPEN: Assertion = {
  kind: 'ocr',
  mode: 'contains',
  text: 'Settings',
  region: { x: 0, y: 0, width: 1, height: 1 },
  ledgerField: 'screen.settings_open',
};

const TAP_ACTION = {
  kind: 'tap',
  target: { strategy: 'normalized', x: 0.4, y: 0.8 },
  // 本轮不声明后置断言：验证通过，但目标还没达成，循环必须再观察一轮。
  expectedPost: [],
  sideEffect: 'reversible',
  reason: 'open the settings screen',
};

/** 「游戏还没开」：launch 之前窗口不存在，之后才出现。 */
class GatedDevice implements DevicePort {
  readonly inner: MockDevice;
  private launched = false;

  constructor(inner: MockDevice) {
    this.inner = inner;
  }

  release(): void {
    this.launched = true;
  }

  capabilities(): DeviceCapabilities {
    return this.inner.capabilities();
  }

  async listWindows(filter: WindowFilter): Promise<WindowSummary[]> {
    if (!this.launched) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'the game is not running yet');
    }
    return this.inner.listWindows(filter);
  }

  bind(target: { gameProfileRef: GameProfileRef; hwndHex: string }): Promise<WindowBinding> {
    return this.inner.bind(target);
  }

  screenshot(opts?: ScreenshotOptions): Promise<Frame> {
    return this.inner.screenshot(opts);
  }

  screenshotStable(opts?: StableScreenshotOptions): Promise<StableFrame> {
    return this.inner.screenshotStable(opts);
  }

  click(point: { x: number; y: number }, opts: InputOptions): Promise<InputDispatchResult> {
    return this.inner.click(point, opts);
  }

  drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    opts: DragOptions,
  ): Promise<InputDispatchResult> {
    return this.inner.drag(from, to, opts);
  }

  key(keys: string[], opts: InputOptions): Promise<InputDispatchResult> {
    return this.inner.key(keys, opts);
  }

  wait(ms: number, signal?: AbortSignal): Promise<void> {
    return this.inner.wait(ms, signal);
  }

  queryWindowState(): Promise<WindowState> {
    return this.inner.queryWindowState();
  }

  probeInput(plan: ProbePlan, signal?: AbortSignal): Promise<InputProbeResult> {
    return this.inner.probeInput(plan, signal);
  }

  cancel(
    reason: 'user_stop' | 'run_timeout' | 'budget_exhausted' | 'shutdown' | 'window_lost',
  ): void {
    this.inner.cancel(reason);
  }
}

class LaunchingHost implements HostPort {
  launches = 0;
  private readonly onLaunch: () => void;

  constructor(onLaunch: () => void) {
    this.onLaunch = onLaunch;
  }

  async launch(args: { executable: string }): Promise<LaunchResult> {
    assert.equal(args.executable, EXECUTABLE);
    this.launches += 1;
    this.onLaunch();
    return { pid: 4242, executable: args.executable };
  }

  async runShell(): Promise<never> {
    throw new Error('not used');
  }

  async statPath(): Promise<never> {
    throw new Error('not used');
  }

  async readFile(): Promise<never> {
    throw new Error('not used');
  }

  async writeFile(): Promise<void> {
    throw new Error('not used');
  }

  async applyPatch(): Promise<never> {
    throw new Error('not used');
  }

  async deletePath(): Promise<never> {
    throw new Error('not used');
  }

  async movePath(): Promise<never> {
    throw new Error('not used');
  }

  async makeDir(): Promise<never> {
    throw new Error('not used');
  }

  async searchFiles(): Promise<never> {
    throw new Error('not used');
  }

  async listDir(): Promise<never> {
    throw new Error('not used');
  }

  async osClick(): Promise<void> {
    throw new Error('not used');
  }

  async osKey(): Promise<void> {
    throw new Error('not used');
  }

  async clipboardRead(): Promise<string> {
    throw new Error('not used');
  }

  async clipboardWrite(): Promise<void> {
    throw new Error('not used');
  }
}

/** OCR 只在真正的点击之后才“看到”设置页；探测点击不算。 */
class ScreenRecognizer {
  private readonly device: MockDevice;

  constructor(device: MockDevice) {
    this.device = device;
  }

  async recognize(
    _request: RecognitionRequest,
    _image: RecognitionImage,
  ): Promise<RecognitionResult> {
    // 探测点击 + 两次循环点击之后设置页才真的打开。
    const gameClicks = this.device.callsLog.filter((call) => call.method === 'click').length;
    const settingsOpen = gameClicks >= 3;
    return {
      kind: 'ocr',
      hit: true,
      candidates: [
        {
          text: settingsOpen ? 'Settings' : 'Main Menu',
          score: 0.95,
          box: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
        },
      ],
    };
  }
}

type StubEndpoint = {
  readonly baseUrl: string;
  readonly chatRequests: Record<string, unknown>[];
  readonly modelListRequests: number;
  close(): Promise<void>;
};

function startStub(): Promise<StubEndpoint> {
  const chatRequests: Record<string, unknown>[] = [];
  let modelListRequests = 0;

  const server: Server = createServer((req, res) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url.endsWith('/models')) {
      modelListRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-chat', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && url.endsWith('/chat/completions')) {
      let body = '';
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          chatRequests.push(JSON.parse(body) as Record<string, unknown>);
        } catch {
          chatRequests.push({ raw: body });
        }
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
            model: 'stub-chat',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        res.write(chunk({ role: 'assistant', content: '' }, null));
        res.write(chunk({ content: JSON.stringify(TAP_ACTION) }, null));
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: 'stub-chat',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 21, completion_tokens: 13, total_tokens: 34 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });

  const { promise, resolve } = Promise.withResolvers<StubEndpoint>();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({
      baseUrl: `http://127.0.0.1:${port}`,
      chatRequests,
      get modelListRequests() {
        return modelListRequests;
      },
      close: async () => {
        server.closeAllConnections();
        const { promise: closed, resolve: done } = Promise.withResolvers<void>();
        server.close(() => done());
        await closed;
      },
    });
  });
  return promise;
}

const clock: Clock = { now: () => Date.UTC(2026, 0, 1, 0, 0, 0) };

test('a run starts with the game closed and finishes the seven-step loop', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-composition-'));
  const stub = await startStub();
  const mock = new MockDevice({ clock: clock.now, acceptedModes: ['post_message'] });
  const device = new GatedDevice(mock);
  const host = new LaunchingHost(() => device.release());
  const events: RunEvent[] = [];
  const sink: EventSink = {
    emit: (event) => {
      events.push(event);
    },
  };
  const cache = new MemoryProbeCacheStore();
  const runtime = createModelRuntime({
    baseUrl: stub.baseUrl,
    apiKey: 'stub-key',
    endpointId: 'stub-endpoint',
    imageInput: true,
  });
  const choices = await runtime.list();
  const model = new PiModelPort({
    runtime,
    choice: runtime.select('auto', choices),
    frameBytes: async (ref) => {
      try {
        return new Uint8Array(await readFile(join(dataRoot, 'frames', ref.relPath)));
      } catch {
        return undefined;
      }
    },
    nextCallId: () => 'call-1',
  });

  const config: RunConfig = {
    dataRoot,
    allowRoots: [dataRoot],
    gameProfileRef: GAME_REF,
    goal: { text: 'open the settings screen', taskGoalType: 'custom' },
    goalAssertions: [SETTINGS_OPEN],
    progressFields: ['screen.settings_open'],
    modelProfileId: model.profile.id,
    modelTimeoutMs: 5000,
    runId: 'run-e2e',
  };

  try {
    const outcome = await runComposition({
      config,
      ports: {
        device,
        host,
        model,
        recognizer: new ScreenRecognizer(mock),
        authorization: new PolicyAuthorizationGate({ unattended: true }),
        probeCache: cache,
        clock,
        events: sink,
        createProbe: async (binding) =>
          new DeviceRuntimeProbe({
            device,
            binding,
            gameProfileRef: GAME_REF,
            probeTargets: [PROBE_TARGET],
            cache,
            clock,
            environment: {
              hostIntegrity: 'medium',
              gameIntegrity: 'medium',
              displayHandleResolution: 'matched',
              contentProtected: false,
            },
          }),
      },
      launch: {
        executable: EXECUTABLE,
        pollIntervalMs: 1,
        timeoutMs: 1000,
        // 假设备的帧是纯色（没有可点击结构），就绪判据必然超时；这个用例正好
        // 证明「超时不是失败、照常探测」，并且把就绪事件与探测顺序钉住。
        readinessTimeoutMs: 1,
      },
      signal: new AbortController().signal,
      sleep: async () => undefined,
    });

    assert.equal(outcome.launched, true, 'the run must start by launching the game');
    assert.equal(host.launches, 1);
    assert.equal(outcome.result.terminal, 'Done', outcome.result.reason);
    assert.equal(outcome.result.steps, 2, 'one tap round, then the done round');
    assert.ok(outcome.result.modelCalls >= 1, 'the loop must really call the model');
    assert.equal(stub.chatRequests.length, outcome.result.modelCalls);
    assert.equal(stub.modelListRequests, 1);

    const types = events.map((event) => event.type);
    // 就绪事件在探测之前，且超时没有拦住这一次运行。
    const readinessPhases = events
      .filter((event) => event.type === 'window.readiness')
      .map((event) => (event.type === 'window.readiness' ? event.phase : ''));
    assert.deepEqual(readinessPhases, ['started', 'timeout']);
    assert.equal(outcome.readiness?.status, 'timeout');
    assert.ok(
      types.indexOf('window.readiness') < types.indexOf('probe.completed'),
      `readiness must precede the probe: ${types.join(',')}`,
    );
    const order = [
      'run.started',
      'probe.completed',
      'checkpoint.written',
      'observe.completed',
      'decision.ready',
      'action.dispatched',
      'verify.completed',
      'observe.completed',
      'decision.ready',
      'run.ended',
    ] as const;
    let cursor = 0;
    for (const type of order) {
      const found = types.indexOf(type, cursor);
      assert.notEqual(
        found,
        -1,
        `event ${type} missing after position ${cursor}: ${types.join(',')}`,
      );
      cursor = found + 1;
    }

    const ended = events.at(-1);
    assert.ok(ended !== undefined);
    assert.equal(ended.type, 'run.ended');
    if (ended.type === 'run.ended') assert.equal(ended.terminal, 'Done');

    const dispatched = events.filter((event) => event.type === 'action.dispatched');
    assert.equal(dispatched.length, 2, 'one tap per round');
    assert.ok(mock.dispatchedCount >= 3, 'probe click plus two loop taps reach the device');

    // 模型真的拿到了这一帧图片：请求体里有一张 data:image/png。
    const body = JSON.stringify(stub.chatRequests[0] ?? {});
    assert.match(body, /data:image\/png;base64,/);

    // 第一轮失败的目标断言写进了账本，第二轮观察把它当作 ledgerDiff 交给循环：
    // 这正是 progressFields 的来源。
    const observations = events.filter((event) => event.type === 'observe.completed');
    assert.equal(observations.length, 2);
    const secondRead = observations[1];
    assert.ok(secondRead !== undefined);
    assert.deepEqual(secondRead.ledgerDiff, [
      { field: 'screen.settings_open', before: null, after: false },
    ]);

    // checkpoint 真的落盘（run-start + 两轮各一个）。
    const checkpointFiles = await readdir(join(dataRoot, 'checkpoints', 'run-e2e'));
    assert.deepEqual(checkpointFiles.sort(), ['0.json', '1.json', '2.json']);

    // 账本快照也进了 checkpoint：来源是断言，失败时置信度只能是 unknown。
    const finalCheckpoint = runCheckpointSchema.parse(
      JSON.parse(await readFile(join(dataRoot, 'checkpoints', 'run-e2e', '2.json'), 'utf8')),
    );
    const entry = finalCheckpoint.ledger.entries['screen.settings_open'];
    assert.ok(entry, 'the goal assertion declares a ledgerField, so the entry must exist');
    assert.equal(entry.value, false);
    assert.equal(entry.source, 'assertion');
    assert.equal(entry.confidence, 'unknown');

    // trace 真的有步骤；帧真的以内容寻址存进 blobs。
    const traceLines = (await readFile(outcome.tracePath, 'utf8')).trim().split('\n');
    assert.ok(
      traceLines.length >= 2,
      `trace should hold a step and a model call, got ${traceLines.length}`,
    );
    const traceTypes = traceLines.map(
      (line) => (JSON.parse(line) as { type?: string }).type ?? 'unknown',
    );
    assert.ok(traceTypes.includes('step'));
    assert.ok(traceTypes.includes('modelCall'));

    const blobs = await readdir(join(dataRoot, 'frames', 'blobs', 'sha256'), {
      recursive: true,
    });
    assert.ok(
      blobs.some((entry) => entry.endsWith('.png')),
      'frames are stored by hash',
    );
  } finally {
    await stub.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('a run injects only the published skill that matches the goal', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-composition-skill-'));
  const stub = await startStub();
  const mock = new MockDevice({ clock: clock.now, acceptedModes: ['post_message'] });
  const device = new GatedDevice(mock);
  device.release();
  const host = new LaunchingHost(() => undefined);
  const events: RunEvent[] = [];
  const sink: EventSink = {
    emit: (event) => {
      events.push(event);
    },
  };
  const cache = new MemoryProbeCacheStore();
  const runtime = createModelRuntime({
    baseUrl: stub.baseUrl,
    apiKey: 'stub-key',
    endpointId: 'stub-endpoint',
    imageInput: true,
  });
  const choices = await runtime.list();
  const model = new PiModelPort({
    runtime,
    choice: runtime.select('auto', choices),
    frameBytes: async () => undefined,
    nextCallId: () => 'call-1',
  });

  const store = new AssetStore(dataRoot, { clock });
  const skillA = skillManifestSchema.parse({
    schemaVersion: 1,
    id: 'skill-a',
    name: 'Settings Opener',
    description: 'Opens the settings screen.',
    applicableGames: [GAME_REF.id],
    taskGoalTypes: ['custom'],
    tags: ['settings'],
    keywords: ['open', 'settings', 'screen'],
    version: '1.0.0',
    author: 'fixture',
    permissions: 'readOnlyText',
  });
  const skillB = skillManifestSchema.parse({
    schemaVersion: 1,
    id: 'skill-b',
    name: 'Generic Checklist',
    description: 'A generic walkthrough.',
    applicableGames: [],
    taskGoalTypes: [],
    tags: [],
    keywords: [],
    version: '1.0.0',
    author: 'fixture',
    permissions: 'readOnlyText',
  });
  for (const [skill, body] of [
    [skillA, '## Open settings\n\nA-BODY-MARKER: click the gear in the top bar.'],
    [skillB, '## Never\n\nB-BODY-MARKER: this body must not reach the prompt.'],
  ] as const) {
    await store.save({
      id: skill.id,
      version: skill.version,
      kind: 'skill',
      files: [
        { path: 'manifest.json', data: JSON.stringify(skill) },
        { path: 'SKILL.md', data: body },
      ],
      publishBlockers: [],
    });
    await store.publish(skill.id, skill.version);
  }

  const config: RunConfig = {
    dataRoot,
    allowRoots: [dataRoot],
    gameProfileRef: GAME_REF,
    goal: { text: 'open the settings screen', taskGoalType: 'custom' },
    goalAssertions: [SETTINGS_OPEN],
    progressFields: ['screen.settings_open'],
    modelProfileId: model.profile.id,
    modelTimeoutMs: 5000,
    runId: 'run-skill-e2e',
  };

  try {
    const outcome = await runComposition({
      config,
      ports: {
        device,
        host,
        model,
        recognizer: new ScreenRecognizer(mock),
        authorization: new PolicyAuthorizationGate({ unattended: true }),
        probeCache: cache,
        clock,
        events: sink,
        createProbe: async (binding) =>
          new DeviceRuntimeProbe({
            device,
            binding,
            gameProfileRef: GAME_REF,
            probeTargets: [PROBE_TARGET],
            cache,
            clock,
            environment: {
              hostIntegrity: 'medium',
              gameIntegrity: 'medium',
              displayHandleResolution: 'matched',
              contentProtected: false,
            },
          }),
      },
      launch: {
        executable: EXECUTABLE,
        pollIntervalMs: 1,
        timeoutMs: 1000,
        readinessTimeoutMs: 1,
      },
      signal: new AbortController().signal,
      sleep: async () => undefined,
    });

    assert.equal(outcome.result.terminal, 'Done');
    assert.equal(outcome.skill.selectedSkillId, 'skill-a');
    assert.ok(outcome.skill.sectionIds.length > 0, 'the selected body must yield sections');

    const prompts = JSON.stringify(stub.chatRequests);
    assert.match(prompts, /A-BODY-MARKER/);
    assert.doesNotMatch(prompts, /B-BODY-MARKER/);

    const audit = JSON.parse(
      (await readFile(join(dataRoot, 'skill-selection.jsonl'), 'utf8')).trim(),
    ) as {
      decision: { selectedSkillId: string | null };
      bodiesLoaded: string[];
      selectedSections: { sectionId: string }[];
    };
    assert.equal(audit.decision.selectedSkillId, 'skill-a');
    assert.deepEqual(audit.bodiesLoaded, ['skill-a']);
    assert.deepEqual(
      audit.selectedSections.map((section) => section.sectionId),
      outcome.skill.sectionIds,
    );
  } finally {
    await stub.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('buildRunRequest carries the requested mode; replay needs no workflowRef', () => {
  const base: RunConfig = {
    dataRoot: 'C:/tmp/data',
    allowRoots: ['C:/tmp/data'],
    gameProfileRef: GAME_REF,
    goal: { text: 'replay the recording', taskGoalType: 'custom' },
    goalAssertions: [SETTINGS_OPEN],
    mode: 'replay',
  };
  const replay = buildRunRequest(base, 'binding-1');
  assert.equal(replay.mode, 'replay');
  assert.equal(buildRunRequest({ ...base, mode: 'record' }, 'binding-1').mode, 'record');
  assert.throws(() => buildRunRequest({ ...base, mode: 'rerun' }, 'binding-1'));
});

test('replay executes a recorded action journal with zero model calls and writes its trace', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-composition-replay-'));
  const mock = new MockDevice({ clock: clock.now, acceptedModes: ['post_message'] });
  const device = new GatedDevice(mock);
  device.release();
  const host = new LaunchingHost(() => undefined);
  const events: RunEvent[] = [];
  const cache = new MemoryProbeCacheStore();
  const traceIn = join(dataRoot, 'recorded.jsonl');
  const frameRef = {
    sha256: 'c'.repeat(64),
    relPath: 'frames/recorded.png',
    width: 1280,
    height: 720,
    space: 'screenshot' as const,
    kind: 'full' as const,
    capturedAt: '2026-01-01T00:00:00.000Z',
  };
  const recorded = (seq: number, action: Record<string, unknown>): string =>
    JSON.stringify({
      schemaVersion: 1,
      type: 'step',
      seq,
      step: {
        seq,
        startedAt: '2026-01-01T00:00:00.000Z',
        durationMs: 1,
        beforeFrame: frameRef,
        action,
        assertionResults: [],
        status: 'success',
      },
    });
  await writeFile(
    traceIn,
    `${[
      recorded(1, {
        kind: 'tap',
        target: { strategy: 'normalized', x: 0.4, y: 0.8 },
        sideEffect: 'reversible',
        reason: 'recorded tap',
      }),
      recorded(2, {
        kind: 'tap',
        target: { strategy: 'normalized', x: 0.4, y: 0.8 },
        sideEffect: 'reversible',
        reason: 'recorded tap',
      }),
    ].join('\n')}\n`,
  );
  let modelCalls = 0;
  const forbiddenModel: ModelPort = {
    profile: {
      id: 'deterministic',
      endpointId: 'none',
      modelId: 'none',
      credentialRef: 'none',
      capabilities: {
        imageInput: false,
        structuredOutput: 'text_only',
        portableSchema: false,
        contextWindowTokens: 1,
        maxOutputTokens: 1,
        streaming: false,
      },
    },
    act: async () => {
      modelCalls += 1;
      throw new Error('replay must not call a model');
    },
    summarize: async () => {
      modelCalls += 1;
      throw new Error('replay must not call a model');
    },
  };

  try {
    const outcome = await runComposition({
      config: {
        dataRoot,
        allowRoots: [dataRoot],
        gameProfileRef: GAME_REF,
        goal: { text: 'replay the recording', taskGoalType: 'custom' },
        goalAssertions: [SETTINGS_OPEN],
        mode: 'replay',
        traceIn,
        runId: 'run-replay',
        modelTimeoutMs: 5000,
      },
      ports: {
        device,
        host,
        model: forbiddenModel,
        recognizer: new ScreenRecognizer(mock),
        authorization: new PolicyAuthorizationGate({ unattended: true }),
        probeCache: cache,
        clock,
        events: {
          emit: (event) => {
            events.push(event);
          },
        },
        createProbe: async (binding) =>
          new DeviceRuntimeProbe({
            device,
            binding,
            gameProfileRef: GAME_REF,
            probeTargets: [PROBE_TARGET],
            cache,
            clock,
            environment: {
              hostIntegrity: 'medium',
              gameIntegrity: 'medium',
              displayHandleResolution: 'matched',
              contentProtected: false,
            },
          }),
      },
      launch: { executable: EXECUTABLE, pollIntervalMs: 1, timeoutMs: 1000 },
      signal: new AbortController().signal,
      sleep: async () => undefined,
    });

    assert.equal(outcome.request.mode, 'replay');
    assert.equal(outcome.result.terminal, 'Done');
    assert.equal(outcome.result.modelCalls, 0);
    assert.equal(modelCalls, 0, 'the model port is never reached');
    assert.equal(
      mock.callsLog.filter((call) => call.method === 'click').length,
      3,
      'probe click plus the two recorded taps',
    );
    const replayTrace = (await readFile(outcome.tracePath, 'utf8')).trim().split('\n');
    assert.equal(replayTrace.length, 2, 'the replay writes its own step evidence');
    assert.ok(
      events.some((event) => event.type === 'decision.ready' && event.source === 'workflow'),
    );
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('a run whose probe finds no accepted input mode ends before run.started', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-composition-fail-'));
  const stub = await startStub();
  const mock = new MockDevice({ clock: clock.now, acceptedModes: [] });
  const events: RunEvent[] = [];
  const runtime = createModelRuntime({
    baseUrl: stub.baseUrl,
    apiKey: 'stub-key',
    endpointId: 'stub-endpoint',
  });
  const choices = await runtime.list();
  const model = new PiModelPort({
    runtime,
    choice: runtime.select('auto', choices),
    frameBytes: async () => undefined,
    nextCallId: () => 'call-1',
  });

  try {
    const outcome = await runComposition({
      config: {
        dataRoot,
        allowRoots: [dataRoot],
        gameProfileRef: GAME_REF,
        goal: { text: 'open the settings screen', taskGoalType: 'custom' },
        goalAssertions: [SETTINGS_OPEN],
        modelProfileId: model.profile.id,
        modelTimeoutMs: 5000,
        runId: 'run-e2e-fail',
      },
      ports: {
        device: mock,
        host: new LaunchingHost(() => undefined),
        model,
        recognizer: new ScreenRecognizer(mock),
        authorization: new PolicyAuthorizationGate({ unattended: true }),
        probeCache: new MemoryProbeCacheStore(),
        clock,
        events: { emit: (event) => events.push(event) },
        createProbe: async (binding) =>
          new DeviceRuntimeProbe({
            device: mock,
            binding,
            gameProfileRef: GAME_REF,
            probeTargets: [PROBE_TARGET],
            cache: new MemoryProbeCacheStore(),
            clock,
            environment: {
              hostIntegrity: 'medium',
              gameIntegrity: 'medium',
              displayHandleResolution: 'matched',
              contentProtected: false,
            },
          }),
      },
      launch: { executable: EXECUTABLE, pollIntervalMs: 1, timeoutMs: 1000 },
      signal: new AbortController().signal,
      sleep: async () => undefined,
    });

    assert.equal(outcome.result.terminal, 'Failed');
    assert.equal(outcome.result.errorCode, 'ENVIRONMENT_UNSUPPORTED');
    assert.equal(
      events.some((event) => event.type === 'run.started'),
      false,
    );
    assert.equal(
      events.some((event) => event.type === 'action.dispatched'),
      false,
    );
    assert.equal(stub.chatRequests.length, 0, 'no model call before a verified probe');
    assert.ok(
      mock.callsLog.some((call) => call.method === 'probeInput'),
      'the probe did run; it just never accepted a mode',
    );
  } finally {
    await stub.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('window composition routes discoverTargets → acquireWindow → observe → tap → done through composeRun', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-window-cross-plane-'));
  // The lease table sweeps dead PIDs; use the test process so the fake window is live.
  const mock = new MockDevice({
    clock: clock.now,
    acceptedModes: ['post_message'],
    window: { pid: process.pid },
  });
  const model = new CrossPlaneScriptedModel(dataRoot);
  const window = { ...DEFAULT_MOCK_WINDOW, pid: process.pid };
  const events: RunEvent[] = [];
  const ports = {
    device: mock,
    host: new LaunchingHost(() => undefined),
    model,
    recognizer: new SettingsAfterClickRecognizer(mock),
    authorization: new PolicyAuthorizationGate({ unattended: true }),
    probeCache: new MemoryProbeCacheStore(),
    clock,
    events: { emit: (event: RunEvent) => events.push(event) },
    createProbe: async () => ({ run: () => fakeProbeOutcome() }),
    targetDiscovery: {
      windows: () => [
        {
          hwndHex: window.hwndHex,
          pid: window.pid,
          title: window.title,
          className: window.className,
          processName: window.processName,
          clientArea: { ...window.clientArea },
          dpi: window.dpi,
          minimized: false,
        },
      ],
      processes: () => [
        {
          pid: window.pid,
          processName: window.processName,
          executablePath: EXECUTABLE,
          startedAt: window.processStartedAt,
        },
      ],
      shortcuts: [],
      windowDetails: async (hwndHex: string) =>
        hwndHex.toLowerCase() === window.hwndHex.toLowerCase()
          ? {
              pid: window.pid,
              hwndHex: window.hwndHex,
              processStartedAt: window.processStartedAt,
              desktopId: 'desktop:test',
              processName: window.processName,
              className: window.className,
              title: window.title,
              accountLabel: 'work',
            }
          : null,
    },
  };

  try {
    const outcome = await runComposition({
      config: {
        dataRoot,
        allowRoots: [dataRoot],
        gameProfileRef: GAME_REF,
        goal: { text: 'open the settings screen of Mock Game', taskGoalType: 'custom' },
        goalAssertions: [CROSS_PLANE_SETTINGS_POST],
        modelProfileId: model.profile.id,
        runId: 'run-cross-plane-cli',
      },
      ports,
      launch: { executable: EXECUTABLE, pollIntervalMs: 1, timeoutMs: 1000 },
      signal: new AbortController().signal,
      sleep: async () => undefined,
    });

    assert.equal(outcome.result.terminal, 'Done', outcome.result.reason ?? '');
    assert.deepEqual(
      model.actions.map((action) => action.kind),
      ['discoverTargets', 'acquireWindow', 'observe', 'tap', 'done'],
    );
    assert.equal(
      mock.callsLog.filter((call) => call.method === 'click').length,
      1,
      'the cross-plane tap reaches the device exactly once',
    );
    assert.ok(
      events.some((event) => event.type === 'action.dispatched'),
      'the tap is dispatched and verified through the unified loop',
    );
    assert.equal(outcome.request.windowBindingId, outcome.binding.bindingId);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('window composition releases the parent write lease and lets a worker tap on its own device', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-window-worker-device-'));
  const pid = process.pid;
  const mock = new MockDevice({
    clock: clock.now,
    acceptedModes: ['post_message'],
    window: { pid },
  });
  const model = new WindowWorkerScriptedModel(dataRoot, 'mock-binding-1');
  const workerDevices: MockDevice[] = [];
  const events: RunEvent[] = [];
  const ports: CompositionPorts = {
    device: mock,
    host: new LaunchingHost(() => undefined),
    model,
    recognizer: new SettingsAfterClickRecognizer(mock, () => model.actions.length >= 4),
    authorization: new PolicyAuthorizationGate({ confirm: async () => true }),
    probeCache: new MemoryProbeCacheStore(),
    clock,
    events: { emit: (event) => events.push(event) },
    createProbe: async () => ({ run: () => fakeProbeOutcome() }),
    createDevice: () => {
      const device = new MockDevice({
        clock: clock.now,
        acceptedModes: ['post_message'],
        window: { pid },
      });
      workerDevices.push(device);
      return {
        device,
        createProbe: async () => ({ run: () => fakeProbeOutcome() }),
      };
    },
  };

  try {
    const outcome = await runComposition({
      config: {
        dataRoot,
        allowRoots: [dataRoot],
        gameProfileRef: GAME_REF,
        goal: { text: 'delegate a tap to a worker', taskGoalType: 'custom' },
        goalAssertions: [CROSS_PLANE_SETTINGS_POST],
        modelProfileId: model.profile.id,
        runId: 'run-window-worker-device',
      },
      ports,
      launch: { executable: EXECUTABLE, pollIntervalMs: 1, timeoutMs: 1_000 },
      signal: new AbortController().signal,
      sleep: async () => undefined,
    });
    assert.equal(outcome.result.terminal, 'Done', outcome.result.reason ?? '');
    assert.deepEqual(
      model.actions.map((action) => action.kind),
      ['tap', 'spawnAgent', 'joinAgent', 'done'],
    );
    assert.equal(mock.callsLog.filter((call) => call.method === 'click').length, 1);
    assert.equal(workerDevices.length, 1);
    assert.equal(workerDevices[0]?.callsLog.filter((call) => call.method === 'click').length, 1);
    const ownership = await readFile(join(dataRoot, 'ownership.jsonl'), 'utf8');
    assert.match(ownership, /"action":"effect".*"ok":true/);
    assert.match(ownership, /"action":"release".*"ok":true/);
    const workerEvents = events.filter(
      (event): event is Extract<RunEvent, { type: 'worker.updated' }> =>
        event.type === 'worker.updated',
    );
    assert.ok(workerEvents.some((event) => event.worker.status === 'running'));
    assert.ok(
      workerEvents.some(
        (event) => event.worker.status === 'completed' && event.worker.role === 'operate',
      ),
    );
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('window composition wires the subagent pool: spawnAgent → joinAgent → done', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-window-subagent-'));
  const mock = new MockDevice({ clock: clock.now, acceptedModes: ['post_message'] });
  const model = new SubagentScriptedModel(dataRoot);
  const ports = {
    device: mock,
    host: new LaunchingHost(() => undefined),
    model,
    recognizer: new SettingsAfterClickRecognizer(mock, () => model.actions.length >= 3),
    authorization: new PolicyAuthorizationGate({ confirm: async () => true }),
    probeCache: new MemoryProbeCacheStore(),
    clock,
    events: { emit: () => undefined },
    createProbe: async () => ({ run: () => fakeProbeOutcome() }),
  };

  try {
    const outcome = await runComposition({
      config: {
        dataRoot,
        allowRoots: [dataRoot],
        gameProfileRef: GAME_REF,
        goal: { text: 'delegate a bounded inspection', taskGoalType: 'custom' },
        goalAssertions: [CROSS_PLANE_SETTINGS_POST],
        modelProfileId: model.profile.id,
        runId: 'run-window-subagent',
      },
      ports,
      launch: { executable: EXECUTABLE, pollIntervalMs: 1, timeoutMs: 1000 },
      signal: new AbortController().signal,
      sleep: async () => undefined,
    });

    assert.equal(outcome.result.terminal, 'Done', outcome.result.reason ?? '');
    assert.deepEqual(
      model.actions.map((action) => action.kind),
      ['spawnAgent', 'joinAgent', 'done'],
      JSON.stringify({
        terminal: outcome.result.terminal,
        reason: outcome.result.reason,
        modelCalls: outcome.result.modelCalls,
      }),
    );
    assert.equal(model.lastJoinResult?.status, 'completed', JSON.stringify(model.lastJoinResult));
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------------- rerun */

/** 模板断言：`goal` 只在两次真实点击后命中；其他标签固定命中。 */
class GoalAfterClicksRecognizer {
  private readonly clicks: () => number;

  constructor(clicks: () => number) {
    this.clicks = clicks;
  }

  async recognize(request: RecognitionRequest): Promise<RecognitionResult> {
    if (request.kind === 'template') {
      const hit = request.templateId !== 'goal' || this.clicks() >= 2;
      return { kind: 'template', hit, score: hit ? 1 : 0 };
    }
    if (request.kind === 'ocr') return { kind: 'ocr', hit: false, candidates: [] };
    if (request.kind === 'feature') return { kind: 'feature', hit: false, count: 0 };
    return { kind: 'color', hit: false, score: 0 };
  }
}

function clickCount(device: MockDevice): number {
  return device.callsLog.filter((call) => call.method === 'click').length;
}

async function fakeProbeOutcome(): Promise<ProbeOutcome> {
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

test('rerun 组合根：已发布 Workflow 跑到 Done，零模型调用，trace 与 checkpoint 标 rerun', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-composition-rerun-'));
  const mock = new MockDevice({ clock: clock.now, acceptedModes: ['post_message'] });
  const events: RunEvent[] = [];
  const workflow = makeWorkflow({
    steps: [clickStep('open-panel'), clickStep('press-start')],
    goalAssertions: [labelAssertion('goal')],
  });

  try {
    const outcome = await runWorkflowReplayComposition({
      config: {
        dataRoot,
        allowRoots: [dataRoot],
        gameProfileRef: GAME_REF,
        goal: { text: 'rerun fixture', taskGoalType: 'workflow_rerun' },
        goalAssertions: [...workflow.goalAssertions],
        mode: 'rerun',
        runId: 'run-rerun',
      },
      workflow,
      workflowRef: WORKFLOW_REF,
      ports: {
        device: mock,
        host: new LaunchingHost(() => undefined),
        model: { profile: { id: 'unused-rerun-model' } } as unknown as ModelPort,
        recognizer: new GoalAfterClicksRecognizer(() => clickCount(mock)),
        authorization: new PolicyAuthorizationGate({ unattended: true }),
        probeCache: new MemoryProbeCacheStore(),
        clock,
        events: { emit: (event) => events.push(event) },
        createProbe: async () => ({ run: () => fakeProbeOutcome() }),
      },
      launch: { executable: EXECUTABLE, pollIntervalMs: 1, timeoutMs: 1000 },
      signal: new AbortController().signal,
      sleep: async () => undefined,
    });

    assert.equal(outcome.result.terminal, 'Done');
    assert.equal(outcome.result.modelCalls, 0);
    assert.equal(outcome.result.steps, 2);
    assert.equal(outcome.request.mode, 'rerun');
    assert.deepEqual(outcome.request.workflowRef, WORKFLOW_REF);

    const decisions = events.filter((event) => event.type === 'decision.ready');
    assert.equal(decisions.length, 2);
    assert.ok(
      decisions.every((event) => event.type === 'decision.ready' && event.source === 'workflow'),
      'every decision must come from the workflow, never the model',
    );

    const lines = (await readFile(outcome.tracePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; step?: { action?: { kind?: string } } });
    assert.equal(lines.filter((line) => line.type === 'modelCall').length, 0);
    const traceSteps = lines.filter((line) => line.type === 'step');
    assert.equal(traceSteps.length, 2);
    assert.ok(traceSteps.every((line) => line.step?.action?.kind === 'tap'));

    const checkpointDir = join(dataRoot, 'checkpoints', 'run-rerun');
    const checkpointFiles = await readdir(checkpointDir);
    assert.ok(checkpointFiles.length > 0, 'a rerun writes checkpoints too');
    const checkpoint = JSON.parse(
      await readFile(join(checkpointDir, checkpointFiles[0] as string), 'utf8'),
    ) as { mode: string; workflowRef?: unknown };
    assert.equal(checkpoint.mode, 'rerun');
    assert.deepEqual(checkpoint.workflowRef, WORKFLOW_REF);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('rerun 组合根：config.mode 不是 rerun 时显式拒绝', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-composition-rerun-mode-'));
  try {
    await assert.rejects(
      runWorkflowReplayComposition({
        config: {
          dataRoot,
          allowRoots: [dataRoot],
          gameProfileRef: GAME_REF,
          goal: { text: 'wrong mode', taskGoalType: 'custom' },
          goalAssertions: [],
          mode: 'explore',
        },
        workflow: makeWorkflow({ steps: [clickStep('only')] }),
        workflowRef: WORKFLOW_REF,
        ports: {
          device: new MockDevice({ clock: clock.now }),
          host: new LaunchingHost(() => undefined),
          model: {} as unknown as ModelPort,
          recognizer: new GoalAfterClicksRecognizer(() => 0),
          authorization: new PolicyAuthorizationGate({ unattended: true }),
          probeCache: new MemoryProbeCacheStore(),
          clock,
          events: { emit: () => undefined },
          createProbe: async () => ({ run: () => fakeProbeOutcome() }),
        },
        launch: { executable: EXECUTABLE },
        signal: new AbortController().signal,
      }),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
        return true;
      },
    );
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

/* ----------------------------------------------------------------- foreground */

test('work ports reopen the saved endpoint without a second key and never send it to an override', {
  skip: process.platform !== 'linux' && process.platform !== 'darwin',
}, async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-work-saved-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const stub = await startStub();
  t.after(() => stub.close());
  const other = await startStub();
  t.after(() => other.close());
  const { vault } = await createCredentialVault({ dataRoot, backend: 'private-file' });
  const authority = new ConfigAuthority(dataRoot, { clock, vault });
  await authority.save(0, {
    endpoint: { baseUrl: `${stub.baseUrl}/models` },
    apiKey: 'local-fixture-only',
    limits: { contextWindowTokens: 32768, maxOutputTokens: 2048 },
  });
  const options = {
    dataRoot,
    allowRoots: [dataRoot],
    events: { emit: () => undefined },
    clock,
    unattended: true,
  };
  const created = await createWorkPorts({ ...options, model: {} });
  assert.equal(stub.modelListRequests, 1);
  assert.equal(created.ports.model.profile.capabilities.contextWindowTokens, 32768);
  assert.equal(created.ports.model.profile.capabilities.maxOutputTokens, 2048);
  await assert.rejects(
    createWorkPorts({ ...options, model: { baseUrl: other.baseUrl } }),
    /no model API key/,
  );
  assert.equal(other.modelListRequests, 0);
});

test('createWorkPorts keeps the desktop device lazy for pure terminal/file work', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-work-lazy-'));
  const stub = await startStub();
  try {
    let starts = 0;
    const created = await createWorkPorts({
      dataRoot,
      allowRoots: [dataRoot],
      allowedExecutables: [],
      model: {
        baseUrl: stub.baseUrl,
        apiKey: 'stub-key',
        contextWindowTokens: 16384,
        maxOutputTokens: 3072,
      },
      events: { emit: () => undefined },
      clock,
      unattended: true,
      deviceFactory: () => {
        starts += 1;
        return new MockDevice({ clock: () => clock.now() });
      },
    });
    assert.equal(created.ports.model.profile.capabilities.contextWindowTokens, 16384);
    assert.equal(created.ports.model.profile.capabilities.maxOutputTokens, 3072);
    assert.equal(created.deviceStarts, 0);
    assert.equal(starts, 0);
    const device = created.ports.device;
    assert.ok(device);
    // Cancelling a never-started device must not construct it.
    device.cancel('user_stop');
    assert.equal(created.deviceStarts, 0);
    assert.equal(starts, 0);
    // The first desktop capability call starts it exactly once.
    device.capabilities();
    assert.equal(created.deviceStarts, 1);
    assert.equal(starts, 1);
    device.capabilities();
    assert.equal(created.deviceStarts, 1);
  } finally {
    await stub.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

class PureWorkModel implements ModelPort {
  readonly profile = {
    id: 'profile-pure-work',
    endpointId: 'endpoint-pure-work',
    modelId: 'model-pure-work',
    credentialRef: 'credential-pure-work',
    capabilities: {
      imageInput: false,
      structuredOutput: 'json_schema' as const,
      portableSchema: true,
      contextWindowTokens: 8_000,
      maxOutputTokens: 1_000,
      streaming: false,
    },
  };
  private readonly actions: AgentAction[];
  readonly calls: DecisionInput[] = [];

  constructor(actions: AgentAction[]) {
    this.actions = actions;
  }

  async act(input: DecisionInput): Promise<ActOutput> {
    this.calls.push(input);
    const action = this.actions.shift();
    if (action === undefined) throw new Error('script exhausted');
    return {
      action,
      rawText: JSON.stringify(action),
      usage: { inputTokens: 1, outputTokens: 1, imageCount: null, costUsd: null },
      callId: `pure-work-call-${this.calls.length}`,
    };
  }

  async summarize(_input: SummaryInput): Promise<SummaryOutput> {
    return {
      text: 'summary',
      usage: { inputTokens: 0, outputTokens: 0, imageCount: null, costUsd: null },
      callId: 'pure-work-summary',
      degraded: false,
    };
  }
}

test('pure Work completes without starting the desktop device', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-pure-work-'));
  const dataRoot = join(root, 'data');
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'note.txt'), 'hello work\n', 'utf8');

  let deviceStarts = 0;
  let inner: MockDevice | undefined;
  const lazyDevice = new Proxy({} as DevicePort, {
    get(_target, property) {
      if (property === 'cancel') {
        return (): void => {
          if (inner !== undefined) inner.cancel('user_stop');
        };
      }
      if (inner === undefined) {
        deviceStarts += 1;
        inner = new MockDevice({ clock: () => clock.now() });
      }
      const value = Reflect.get(inner as object, property, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
  });

  let reads = 0;
  const host = {
    readFile: async (args: { path: string }) => {
      reads += 1;
      const content = await readFile(args.path, 'utf8');
      return {
        content,
        bytes: Buffer.byteLength(content),
        truncated: false,
        realPath: args.path,
        size: Buffer.byteLength(content),
        mtimeMs: 1_000,
        totalLines: content.split('\n').length,
        startLine: 1,
        endLine: content.split('\n').length,
      };
    },
  } as unknown as HostPort;
  const model = new PureWorkModel([
    {
      kind: 'readFile',
      path: join(workspace, 'note.txt'),
      sideEffect: 'readOnly',
      reason: 'read the note',
    },
    {
      kind: 'done',
      expectedPost: [],
      sideEffect: 'readOnly',
      reason: 'work is finished',
    },
  ]);
  const ports: WorkPorts = {
    host,
    model,
    authorization: new PolicyAuthorizationGate({ unattended: true }),
    clock,
    events: { emit: () => undefined },
    device: lazyDevice,
  };
  try {
    const outcome = await runWorkComposition({
      config: {
        dataRoot,
        workspaceRoot: workspace,
        allowedRoots: [workspace],
        goal: 'read the note and finish',
        sessionId: 'session-pure-work',
        runId: 'run-pure-work',
        modelProfileId: model.profile.id,
      },
      ports,
      signal: new AbortController().signal,
    });
    assert.equal(reads, 1);
    assert.equal(deviceStarts, 0);
    assert.equal(outcome.result.terminal, 'Done');
    assert.equal(outcome.result.modelCalls, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('createCliPorts：只有 foreground=true 才给执行层前台授权', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-composition-foreground-'));
  const base = {
    dataRoot,
    allowRoots: [dataRoot],
    executable: EXECUTABLE,
    model: {},
    events: { emit: () => undefined },
    clock,
    unattended: true,
    hostIntegrity: 'medium' as const,
    probeTargets: [],
    gameProfileRef: GAME_REF,
    recognizer: 'none' as const,
    skipModel: true,
  };
  try {
    const denied = await createCliPorts({ ...base, foreground: false });
    try {
      await assert.rejects(denied.ports.host.osClick({ x: -1, y: 4 }), (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.code, ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);
        return true;
      });
    } finally {
      await denied.close();
    }

    const allowed = await createCliPorts({ ...base, foreground: true });
    try {
      // 授权门放行后才会走到坐标校验；负坐标在启动任何脚本之前就被拒绝。
      await assert.rejects(allowed.ports.host.osClick({ x: -1, y: 4 }), (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.code, ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS);
        return true;
      });
    } finally {
      await allowed.close();
    }
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
