import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertRecognitionReady,
  type CliPorts,
  type CliPortsOptions,
  createCliPorts,
} from '../../src/cli/composition.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { RunEventBatch } from '../../src/contracts/ipc.js';
import { IPC_INVOKE_CHANNELS } from '../../src/contracts/ipc.js';
import { type AgentAction, agentActionSchema } from '../../src/contracts/model.js';
import type { EventSink as LoopEventSink } from '../../src/core/loop/ports.js';
import { selectSkillForRun } from '../../src/core/skill/runtime.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { createRouter, type Router } from '../../src/main/ipc/router.js';
import type { EventSink, GuiService } from '../../src/main/services/gui-service.js';
import { RealGuiService } from '../../src/main/services/real-service.js';

/**
 * T27 production-path assertions (availableMeansUsable).
 *
 * The controlled endpoint is a local HTTP stub that speaks the OpenAI-compatible
 * wire protocol; the application under test is the built CLI / non-Demo GUI.
 * Every test asserts an observable terminal fact (target file, Trace, session
 * projection) and, for the unavailable scenarios, that the production path
 * fails or refuses explicitly instead of silently importing a module, defining
 * a tool, or pretending success.
 */

const REPO = process.cwd();
const CLI = path.join(REPO, 'dist', 'src', 'cli', 'index.js');

function sha256(bytes: Buffer | string): string {
  const hash = createHash('sha256');
  hash.update(bytes);
  return hash.digest('hex');
}

function sseAction(res: ServerResponse, action: unknown): void {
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
  res.write(chunk({ content: JSON.stringify(action) }, null));
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'stub-chat',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

type ModelStub = {
  readonly baseUrl: string;
  readonly requests: readonly string[];
  close(): Promise<void>;
};

type StubScript = (callIndex: number, body: string) => AgentAction | Record<string, unknown>;

async function startModelStub(script: StubScript): Promise<ModelStub> {
  const requests: string[] = [];
  let calls = 0;
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-chat', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && url.endsWith('/chat/completions')) {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        requests.push(body);
        const action = script(calls, body);
        calls += 1;
        sseAction(res, action);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `unexpected ${req.method} ${url}` } }));
  });
  const { promise, resolve } = Promise.withResolvers<ModelStub>();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({
      baseUrl: `http://127.0.0.1:${port}`,
      requests,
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

function runCli(
  args: readonly string[],
  options: { cwd?: string; cli?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    code: number;
    stdout: string;
    stderr: string;
  }>();
  const child = spawn(process.execPath, [options.cli ?? CLI, ...args], {
    cwd: options.cwd ?? REPO,
    env: { ...process.env, CAPYAGENT_DATA_ROOT: '', ...options.env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('error', reject);
  child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  return promise;
}

async function findTraceFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const visits = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visits(full);
      else if (entry.isFile() && entry.name === 'trace.jsonl') found.push(full);
    }
  };
  await visits(path.join(root, 'traces'));
  return found.sort();
}

const READ_ACTION: AgentAction = {
  kind: 'readFile',
  path: 'numbers.txt',
  expectedPost: [],
  sideEffect: 'readOnly',
  reason: 'read numbers.txt',
};

const WRITE_ACTION: AgentAction = {
  kind: 'writeFile',
  path: 'sum.txt',
  content: '10\n',
  expectedPost: [],
  sideEffect: 'dangerous',
  reason: 'write the verified sum',
};

const DONE_ACTION: AgentAction = {
  kind: 'done',
  expectedPost: [],
  sideEffect: 'readOnly',
  reason: 'sum written and read back',
};

/* ---------------------------------------------------------------- CLI path */

test('availableMeansUsable: CLI work runs from intent to verified file with tool results in the next model round', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-prod-cli-'));
  const workspace = path.join(root, 'workspace');
  const dataRoot = path.join(root, 'data');
  const keyFile = path.join(root, 'key.txt');
  const stub = await startModelStub((index) => {
    if (index === 0) return READ_ACTION;
    if (index === 1) return WRITE_ACTION;
    return DONE_ACTION;
  });
  try {
    await mkdir(workspace, { recursive: true });
    const numbers = '2\n3\n5\n';
    await writeFile(path.join(workspace, 'numbers.txt'), numbers, 'utf8');
    await writeFile(keyFile, 'stub-key\n', 'utf8');
    const before = sha256(await readFile(path.join(workspace, 'numbers.txt')));

    const outcome = await runCli([
      'work',
      '--workspace',
      workspace,
      '--goal',
      '只读取这个目录的 numbers.txt，求和，把结果写入同目录 sum.txt，再读回验证。不要修改原文件。',
      '--data-root',
      dataRoot,
      '--base-url',
      stub.baseUrl,
      '--api-key-file',
      keyFile,
      '--model',
      'auto',
      '--allow-dangerous',
    ]);
    assert.equal(outcome.code, 0, `${outcome.stdout}\n${outcome.stderr}`);
    assert.match(outcome.stdout, /terminal\s+Done/);
    assert.equal(stub.requests.length, 3, 'the loop must decide three times');
    const second = JSON.parse(stub.requests[1] ?? '{}') as {
      messages?: Array<{ content?: unknown }>;
    };
    const secondText = (second.messages ?? [])
      .map((message) =>
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
      )
      .join('\n');
    assert.match(secondText, /numbers\.txt/);
    assert.match(secondText, /last tool result #\S+ readFile/);
    assert.match(secondText, /2\s*\n\s*3\s*\n\s*5/);
    const third = stub.requests[2] ?? '';
    assert.match(third, /sum\.txt/);

    assert.equal(sha256(await readFile(path.join(workspace, 'numbers.txt'))), before);
    assert.equal(await readFile(path.join(workspace, 'sum.txt'), 'utf8'), '10\n');
    const traces = await findTraceFiles(dataRoot);
    assert.ok(traces.length >= 1, 'a Trace must be persisted for the run');
    const traceText = await readFile(traces[0] as string, 'utf8');
    assert.match(traceText, /readFile/);
    assert.match(traceText, /writeFile/);
    assert.match(traceText, /toolResult/);
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});

/* ----------------------------------------------------------------- GUI path */

test('availableMeansUsable: non-Demo GUI work run starts from intent, asks approval via IPC, and shows the verified terminal state', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-prod-gui-'));
  const workspace = path.join(root, 'workspace');
  const dataRoot = path.join(root, 'data');
  const stub = await startModelStub((index) => {
    if (index === 0) return READ_ACTION;
    if (index === 1) return WRITE_ACTION;
    return DONE_ACTION;
  });
  let service: RealGuiService | undefined;
  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(dataRoot, { recursive: true });
    await writeFile(path.join(workspace, 'numbers.txt'), '2\n3\n5\n', 'utf8');
    await writeFile(path.join(dataRoot, 'key.txt'), 'stub-key\n', 'utf8');
    await writeFile(
      path.join(dataRoot, 'gui-runtime.json'),
      `${JSON.stringify(
        {
          model: {
            baseUrl: stub.baseUrl,
            apiKeyFile: 'key.txt',
            modelId: 'auto',
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const batches: RunEventBatch[] = [];
    const pendingAuth: Array<{
      authId: string;
      runId: string;
      stepId: string;
    }> = [];
    const authReplies: Array<Promise<unknown>> = [];
    let router: Router | undefined;
    const sink: EventSink = {
      runEvent(batch) {
        batches.push(batch);
        for (const entry of batch.events) {
          const event = entry.event;
          if (event.type !== 'authorization.required') continue;
          pendingAuth.push({
            authId: event.authId,
            runId: event.runId,
            stepId: event.stepId,
          });
          const authId = event.authId;
          const runId = event.runId;
          const stepId = event.stepId;
          setImmediate(() => {
            if (router === undefined) return;
            authReplies.push(
              router.dispatch('capyagent:auth:respond', {
                requestId: `auth-${authId}`,
                payload: {
                  authId,
                  scope: { runId, stepId },
                  decision: 'approve_once',
                },
              }),
            );
          });
        }
      },
      capabilityEvent() {},
    };

    service = new RealGuiService({ sink, dataRoot });
    router = createRouter({ service, register: () => undefined, log: () => undefined });

    const envelope = (await router.dispatch('capyagent:goal:submit', {
      requestId: 'goal-1',
      payload: {
        text: 'sum numbers.txt into sum.txt and verify',
        mode: 'work',
        workspaceRoot: workspace,
      },
    })) as {
      ok: boolean;
      code?: string;
      data?: { accepted: boolean; sessionId: string; runId?: string };
    };
    assert.equal(envelope.ok, true, JSON.stringify(envelope));
    assert.equal(envelope.data?.accepted, true);
    assert.ok(envelope.data?.runId);
    const subscribed = (await router.dispatch('capyagent:run:subscribe', {
      requestId: 'sub-1',
      payload: { runId: envelope.data?.runId as string, fromSeq: 0 },
    })) as { ok: boolean };
    assert.equal(subscribed.ok, true, 'the renderer must be able to subscribe to run events');

    await service.waitForIdle();
    await Promise.all(authReplies);
    assert.ok(pendingAuth.length >= 1, 'dangerous writeFile must trigger an authorization card');
    assert.equal(stub.requests.length, 3);

    const opened = (await router.dispatch('capyagent:session:open', {
      requestId: 'open-1',
      payload: { sessionId: envelope.data?.sessionId as string },
    })) as {
      ok: boolean;
      data?: {
        session: { runCount?: number };
        runs: Array<{ runId: string; terminal?: string }>;
        items: Array<{ kind: string }>;
      };
    };
    assert.equal(opened.ok, true);
    const run = opened.data?.runs.find((entry) => entry.runId === envelope.data?.runId);
    assert.equal(run?.terminal, 'Done');
    const kinds = (opened.data?.items ?? []).map((item) => item.kind);
    assert.ok(kinds.includes('user_goal'));
    assert.ok(kinds.includes('agent_conclusion'));
    assert.ok(
      batches.some((batch) => batch.events.some((entry) => entry.event.type === 'run.ended')),
    );

    assert.equal(await readFile(path.join(workspace, 'sum.txt'), 'utf8'), '10\n');
    assert.match(stub.requests[1] ?? '', /numbers\.txt/);
    const traces = await findTraceFiles(dataRoot);
    assert.ok(traces.length >= 1);
    assert.match(await readFile(traces[0] as string, 'utf8'), /toolResult/);
  } finally {
    await service?.dispose();
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});

/* --------------------------------------------------- unavailable scenarios */

test('unavailable recognizer fails explicitly instead of falling back to none', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-prod-recognizer-'));
  const ocrDir = path.join(root, 'empty-ocr');
  const templatesDir = path.join(root, 'empty-templates');
  let ports: CliPorts | undefined;
  try {
    await mkdir(ocrDir, { recursive: true });
    await mkdir(templatesDir, { recursive: true });
    const events: LoopEventSink = {
      emit() {},
    };
    const options: CliPortsOptions = {
      dataRoot: root,
      allowRoots: [root],
      executable: 'C:/mock/none.exe',
      model: {},
      events,
      clock: { now: () => Date.now() },
      unattended: true,
      hostIntegrity: 'medium',
      probeTargets: [],
      gameProfileRef: { id: 'mock', version: '1.0.0', contentHash: 'a'.repeat(64) },
      recognizer: 'maa',
      ocrModelDir: ocrDir,
      templatesDir,
      skipModel: true,
    };
    let explicit: CapyAgentError | undefined;
    try {
      ports = await createCliPorts(options);
      assert.equal(ports.recognizer, 'maa', 'the maa choice must not be silently replaced');
      try {
        assertRecognitionReady(ports.recognition);
        assert.fail('missing OCR model must fail readiness');
      } catch (error) {
        if (!(error instanceof CapyAgentError)) throw error;
        explicit = error;
      }
    } catch (error) {
      if (!(error instanceof CapyAgentError)) throw error;
      explicit = error;
    }
    assert.ok(explicit !== undefined, 'unavailable recognizer must be an explicit CapyAgentError');
    assert.ok(
      explicit.code === ERROR.DEVICE_RECOGNITION_MODEL_MISSING ||
        explicit.code === ERROR.DEVICE_MAA_LOAD_FAILED,
      `unexpected recognizer error ${explicit.code}: ${explicit.message}`,
    );
  } finally {
    await ports?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('unavailable approval response denies the dangerous action without retry or file effect', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-prod-approval-'));
  const workspace = path.join(root, 'workspace');
  const dataRoot = path.join(root, 'data');
  const keyFile = path.join(root, 'key.txt');
  const stub = await startModelStub(() => WRITE_ACTION);
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(keyFile, 'stub-key\n', 'utf8');
    const outcome = await runCli([
      'work',
      '--workspace',
      workspace,
      '--goal',
      'write a file without any approval channel',
      '--data-root',
      dataRoot,
      '--base-url',
      stub.baseUrl,
      '--api-key-file',
      keyFile,
      '--model',
      'auto',
    ]);
    assert.notEqual(outcome.code, 0, 'a denied dangerous action must not report success');
    assert.match(outcome.stdout, /terminal\s+Failed/);
    assert.match(
      `${outcome.stdout}\n${outcome.stderr}`,
      /AUTHORIZATION_REQUIRED|no_confirmation_channel|dangerous|授权|denied|refused/i,
    );
    assert.ok(stub.requests.length >= 1 && stub.requests.length <= 2);
    await assert.rejects(readFile(path.join(workspace, 'sum.txt'), 'utf8'));
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI 拒绝已删除的运行上限，不能悄悄改变任务', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-retired-'));
  try {
    for (const args of [
      ['--max-steps', '1'],
      ['--max-tokens', '2'],
      ['--max-duration-ms', '1000'],
      ['--endpoint-id', 'foo'],
    ]) {
      const outcome = await runCli(['work', '--workspace', root, '--goal', 'read', ...args]);
      assert.equal(outcome.code, 2);
      assert.match(outcome.stderr, /unknown option|未知选项/);
    }
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unavailable current Skill fails explicitly and never injects an empty/fake body as success', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-prod-skill-'));
  try {
    const store = new AssetStore(dataRoot, { clock: { now: () => Date.UTC(2026, 0, 1) } });
    await store.save({
      id: 'skill.broken',
      version: '1.0.0',
      kind: 'skill',
      files: [
        {
          path: 'manifest.json',
          data: JSON.stringify({
            schemaVersion: 1,
            id: 'skill.broken',
            name: 'Broken Skill',
            description: 'manifest exists without a readable body',
            applicableGames: ['mock'],
            taskGoalTypes: ['custom'],
            tags: [],
            keywords: ['numbers'],
            version: '1.0.0',
            author: 'test',
            permissions: 'readOnlyText',
          }),
        },
      ],
      publishBlockers: [],
    });
    await store.publish('skill.broken', '1.0.0');

    await assert.rejects(
      selectSkillForRun({
        dataRoot,
        query: {
          gameProfileRef: { id: 'mock', version: '1.0.0', contentHash: 'a'.repeat(64) },
          taskGoalType: 'custom',
          userGoalText: 'numbers sum',
        },
        runId: 'run-broken-skill',
        mode: 'work',
        clock: { now: () => Date.UTC(2026, 0, 1) },
        store,
      }),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError, 'the failure must be a stable contract error');
        assert.ok(
          [
            ERROR.STORE_VERSION_NOT_FOUND,
            ERROR.STORE_CHECKSUM_MISMATCH,
            ERROR.CONTRACT_PARAM_INVALID,
            ERROR.CONTRACT_VALIDATION_FAILED,
          ].includes(error.code as never),
          `unexpected error code ${error.code}`,
        );
        return true;
      },
    );
    // No audit line claiming a successful selection may be written on a failed load.
    await assert.rejects(readFile(path.join(dataRoot, 'skill-selection.jsonl'), 'utf8'));
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

function spawnActionProbe(): Record<string, unknown> {
  return {
    kind: 'spawnAgent',
    goal: 'probe the subagent broker',
    scope: { workspaceRoots: [], appIds: [], accountAliases: [], effects: [], networkOrigins: [] },
    role: 'investigate',
    expectedPost: [],
    sideEffect: 'readOnly',
    reason: 'delegate a bounded probe',
  };
}

test('unavailable subagent broker fails explicitly instead of reporting a fake child result', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-prod-subagent-'));
  const workspace = path.join(root, 'workspace');
  const dataRoot = path.join(root, 'data');
  const keyFile = path.join(root, 'key.txt');
  const probe = spawnActionProbe();
  const spawnSupported = agentActionSchema.safeParse(probe).success;
  const stub = await startModelStub((index) => (index === 0 ? probe : READ_ACTION));
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, 'numbers.txt'), '2\n3\n5\n', 'utf8');
    await writeFile(keyFile, 'stub-key\n', 'utf8');

    let cli = CLI;
    let copiedRoot: string | undefined;
    if (spawnSupported) {
      // Simulate an unavailable worker broker: keep the production CLI and
      // runtime packages, but remove the forked worker entry from a copy.
      copiedRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-prod-worker-copy-'));
      await cp(path.join(REPO, 'dist'), path.join(copiedRoot, 'dist'), { recursive: true });
      await symlink(
        path.join(REPO, 'node_modules'),
        path.join(copiedRoot, 'node_modules'),
        'junction',
      );
      const workerEntry = path.join(copiedRoot, 'dist', 'src', 'app', 'worker-entry.js');
      await rm(workerEntry, { force: true });
      cli = path.join(copiedRoot, 'dist', 'src', 'cli', 'index.js');
    }

    const outcome = await runCli(
      [
        'work',
        '--workspace',
        workspace,
        '--goal',
        'probe the unavailable subagent broker',
        '--data-root',
        dataRoot,
        '--base-url',
        stub.baseUrl,
        '--api-key-file',
        keyFile,
        '--model',
        'auto',
      ],
      spawnSupported ? { cli } : {},
    );
    assert.notEqual(outcome.code, 0, 'unavailable subagent broker must fail explicitly');
    assert.match(
      `${outcome.stdout}\n${outcome.stderr}`,
      /spawnAgent|worker|broker|MODEL_RESPONSE|INVALID|unavailable|FAILED|Failed/i,
    );
    assert.equal(stub.requests.length, 1, 'an unavailable broker must not be retried or faked');
    await assert.rejects(readFile(path.join(workspace, 'sum.txt'), 'utf8'));
    if (copiedRoot !== undefined) await rm(copiedRoot, { recursive: true, force: true });
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('unavailable plugin transport exposes only explicit errors, never a silent success channel', async () => {
  const hasPluginList = Object.hasOwn(IPC_INVOKE_CHANNELS, 'capyagent:plugin:list');
  if (!hasPluginList) {
    const router = createRouter({
      service: {} as GuiService,
      register: () => undefined,
      log: () => undefined,
    });
    const envelope = (await router.dispatch('capyagent:plugin:list', {
      requestId: 'plugin-probe-1',
      payload: {},
    })) as { ok: boolean; code?: string };
    assert.equal(envelope.ok, false);
    assert.equal(envelope.code, ERROR.IPC_CHANNEL_UNKNOWN);

    const cli = await runCli(['plugin', 'list']);
    assert.notEqual(cli.code, 0, 'an absent plugin command must exit non-zero');
    assert.match(`${cli.stdout}\n${cli.stderr}`, /未知命令|plugin|unknown/i);
    return;
  }

  // Once plugin channels exist, a missing/unconfigured transport must still be
  // explicit: listing without configuration returns an empty list, and trying
  // to enable/register an unknown service returns an error envelope.
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-prod-plugin-'));
  let service: RealGuiService | undefined;
  try {
    await mkdir(path.join(root, 'data'), { recursive: true });
    const sink: EventSink = { runEvent() {}, capabilityEvent() {} };
    service = new RealGuiService({ sink, dataRoot: path.join(root, 'data') });
    const router = createRouter({ service, register: () => undefined, log: () => undefined });
    const listed = (await router.dispatch('capyagent:plugin:list', {
      requestId: 'plugin-probe-2',
      payload: {},
    })) as { ok: boolean; data?: unknown[]; code?: string };
    if (listed.ok) {
      assert.deepEqual(listed.data, [], 'no transport is configured in a fresh data root');
    } else {
      assert.ok(
        listed.code !== undefined,
        'unavailable plugin transport must return a stable code',
      );
    }
    const unknown = (await router.dispatch('capyagent:plugin:enable', {
      requestId: 'plugin-probe-3',
      payload: { serverId: 'missing-transport' },
    })) as { ok: boolean; code?: string };
    assert.equal(
      unknown.ok,
      false,
      'enabling an unknown/unavailable transport must fail explicitly',
    );
  } finally {
    await service?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
