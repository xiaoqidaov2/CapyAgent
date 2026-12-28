import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EffectAuthorizationGate } from '../../src/app/authorization.js';
import { McpTransport } from '../../src/app/mcp-transport.js';
import { PluginHost } from '../../src/app/plugin-host.js';
import { createProductionWorkerBroker } from '../../src/app/worker-broker.js';
import { WorkerPool } from '../../src/app/worker-pool.js';
import { scopeSchema } from '../../src/contracts/execution.js';
import { pluginManifestSchema } from '../../src/contracts/plugin-manifest.js';
import { runRequestSchema } from '../../src/contracts/run.js';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';
import { runLoop } from '../../src/core/loop/loop.js';
import { computeToolManifestHash, ToolRegistry } from '../../src/core/loop/tool-registry.js';
import { modelTurnSummarizer } from '../../src/core/session/history.js';
import { createLinuxHost } from '../../src/device/linux/host.js';
import { PiModelPort } from '../../src/model/port.js';
import { createModelRuntime } from '../../src/model/runtime.js';
import { fixtureCatalog } from '../fixtures/mcp-server.js';
import { makeHarness, makeObserver } from '../loop/fixtures.js';

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const mcpScript = fileURLToPath(new URL('../fixtures/mcp-server.js', import.meta.url));
const privatePrefix = 'private-otlp-fixture-';
const marker = (name: string) => `${privatePrefix}${name}`;
const key = marker('synthetic-provider-key');
const modelId = marker('model-id');
const sessionId = marker('session-id');
const runId = marker('run-id');
const agentId = marker('parent-agent-id');
const workerId = (n: number) => marker(`worker-id-${n}`);
const pluginId = marker('plugin-id');
const sample = marker('filename.txt');
const content = marker('file-content');
const missing = marker('missing.txt');
const pluginText = marker('plugin-arguments-and-output');
const summaryText = marker('summary-output');
const baseAction = { expectedPost: [], sideEffect: 'readOnly', reason: marker('action-reason') };
const done = { ...baseAction, kind: 'done' };
const read = (path: string) => ({ ...baseAction, kind: 'readFile', path });
const shells = [
  { ...baseAction, kind: 'shell', command: `printf '%s' '${marker('shell-output')}'; exit 125` },
  { ...baseAction, kind: 'shell', command: 'exec /bin/sleep 5', timeoutMs: 100 },
  { ...baseAction, kind: 'shell', command: 'exit 0' },
];
const plugin = (tool: string, args: object) => ({
  ...baseAction,
  kind: 'invokePlugin',
  toolId: `mcp.${pluginId}.${tool}`,
  args,
});

async function modelPort(url: string) {
  const runtime = createModelRuntime({
    baseUrl: url,
    endpointId: marker('provider'),
    modelId,
    apiKey: key,
    selection: 'pinned',
  });
  let call = 0;
  return new PiModelPort({
    runtime,
    choice: runtime.select(modelId, await runtime.list()),
    frameBytes: async () => undefined,
    nextCallId: () => marker(`model-call-${++call}`),
  });
}

async function runFixture(root: string, url: string, full: boolean) {
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, sample), content);
  const linuxHost = createLinuxHost({
    workspaceRoot: workspace,
    allowedRoots: [workspace],
    allowedExecutables: [],
  });
  const shellResults: [number | null, boolean][] = [];
  const host = {
    ...linuxHost,
    async runShell(args: Parameters<typeof linuxHost.runShell>[0]) {
      const result = await linuxHost.runShell(args);
      shellResults.push([result.exitCode, result.timedOut]);
      return result;
    },
  };
  const harness = makeHarness({ clock: { now: Date.now } });
  const scope = scopeSchema.parse({
    workspaceRoots: [workspace],
    appIds: [],
    accountAliases: [],
    networkOrigins: [],
    effects: ['readFile', 'shell', 'pluginCall', 'spawnAgent'],
    rev: 1,
  });
  const clock = harness.ports.clock;
  const authorization = new EffectAuthorizationGate({
    mode: 'ask',
    scope,
    clock,
    confirm: async () => 'approve_once',
  });
  const deps = {
    ports: { ...harness.ports, authorization },
    model: await modelPort(`${url}/main/v1`),
    observer: makeObserver(),
    device: harness.device,
    host,
    hostPolicy: { allowedRoots: [workspace], cwd: workspace },
    workspaceProbe: { run: () => access(workspace) },
  };
  const request = runRequestSchema.parse({
    schemaVersion: 1,
    sessionId,
    mode: 'work',
    goal: { text: marker('prompt') },
    params: {},
    authorizationRefs: [],
    modelProfileId: marker('profile'),
  });
  const options = {
    runId,
    agentId,
    signal: new AbortController().signal,
    workspace: { root: workspace, cwd: workspace, allowedRoots: [workspace] },
  };
  if (!full) {
    const result = await runLoop(deps, request, options);
    assert.equal(result.terminal, 'Done', result.reason);
    return;
  }

  const ledger = await AttemptLedger.open({ runDir: join(root, 'run'), clock, runId });
  let workers: WorkerPool;
  const broker = createProductionWorkerBroker({
    model: await modelPort(`${url}/worker/v1`),
    host,
    authorization,
    clock,
    workspaceRoot: workspace,
    runId,
    parentAgentId: agentId,
    getPool: () => workers,
  });
  let worker = 0;
  workers = new WorkerPool({
    runId,
    parentAgentId: agentId,
    parentScope: scope,
    parentTools: ['readFile', 'shell'],
    ledger,
    parentTraceId: marker('internal-parent-trace'),
    broker,
    clock,
    workerWorkspaceRoot: workspace,
    idFactory: () => workerId(++worker),
  });
  const registry = new ToolRegistry();
  const transport = new McpTransport({ registry, clock });
  const tools = fixtureCatalog();
  const manifestHash = computeToolManifestHash(tools);
  const pluginHost = new PluginHost({
    registry,
    transport,
    authorization,
    clock,
    manifests: [
      pluginManifestSchema.parse({
        schemaVersion: 1,
        serverId: pluginId,
        version: '1.0.0',
        transport: 'stdio',
        manifestHash,
        reviewedAt: new Date(0).toISOString(),
        reviewedBy: 'local-test',
        maxRisk: 'irreversible',
        serverEffects: ['spawnProcess'],
        effectCeilings: [
          { capability: 'filesystem.read', maxRisk: 'readOnly', description: 'Fixture read' },
        ],
        dataDestinations: ['local:stdio-child'],
        possiblePowers: ['returns text'],
        tools: tools.map(({ toolId }) => ({
          toolId,
          effects: [{ capability: 'filesystem.read', risk: 'readOnly' }],
        })),
      }),
    ],
  });
  try {
    await transport.registerServer({
      id: pluginId,
      version: '1.0.0',
      transport: 'stdio',
      manifestHash,
      exeAndArgs: [process.execPath, mcpScript],
    });
    assert.equal((await pluginHost.enableServer(pluginId)).state, 'connected');
    await pluginHost.beginRun({
      runId,
      agentId,
      stepId: marker('plugin-step'),
      scopeRev: scope.rev,
    });
    const result = await runLoop({ ...deps, workers, pluginHost }, request, {
      ...options,
      ledger,
      trajectoryLimit: 4,
      summaryEverySteps: 4,
    });
    assert.equal(result.terminal, 'Done', result.reason);
    const steps = harness.recorded.traceSteps;
    assert.deepEqual(
      steps.filter(({ action }) => action.kind === 'shell').map(({ toolResult }) => toolResult?.ok),
      [true, true, true],
    );
    const reads = steps.flatMap(({ toolResult }) =>
      toolResult?.actionKind === 'readFile' ? [toolResult] : [],
    );
    assert.deepEqual(
      reads.map(({ ok }) => ok),
      [true, false],
    );
    assert.ok(reads[0]?.summary.includes(content));
    const joins = await Promise.all([
      workers.joinAgent(workerId(1)),
      workers.joinAgent(workerId(2)),
    ]);
    assert.deepEqual(
      joins.map((result) => result.status),
      ['completed', 'failed'],
    );
    assert.equal(joins[0]?.evidenceRefs.length, 1 + shells.length);
    const expectedShellResults = [
      [125, false],
      [null, true],
      [0, false],
    ];
    assert.deepEqual(shellResults, [...expectedShellResults, ...expectedShellResults]);
    assert.deepEqual(
      pluginHost.mediationLog.map(({ outcome, dispatched }) => [outcome, dispatched]),
      [
        ['allowed', true],
        ['failed', true],
      ],
    );
    assert.ok(steps.some((step) => step.toolResult?.summary.includes(pluginText)));
  } finally {
    await workers.cancelAll();
    await pluginHost.endRun();
    await transport.removeServer(pluginId);
  }
  // Same process and session, independent run context.
  const next = await runLoop(deps, request, { ...options, runId: marker('next-run-id') });
  assert.equal(next.terminal, 'Failed', next.reason);
  const historySummary = await modelTurnSummarizer(deps.model)([
    { goalText: marker('history-goal'), evidence: [], at: new Date(0).toISOString() },
  ]);
  assert.equal(historySummary, undefined, 'an empty summary should trigger history fallback');
}

function answer(res: ServerResponse, value: unknown) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta: object, finishReason: string | null, usage?: object) => {
    res.write(
      `data: ${JSON.stringify({
        id: marker('provider-request'),
        object: 'chat.completion.chunk',
        model: modelId,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        usage,
      })}\n\n`,
    );
  };
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  send({ role: 'assistant', content: text }, null);
  send({}, 'stop', { prompt_tokens: 123, completion_tokens: 31, total_tokens: 154 });
  res.end('data: [DONE]\n\n');
}

async function fixture(t: TestContext, full = false) {
  const root = await mkdtemp(join(tmpdir(), 'capy-otel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'otel.ndjson');
  const calls: {
    path: string;
    method: string | undefined;
    contentType: string | undefined;
    authorization: string | undefined;
    body: string;
  }[] = [];
  const spawn = (n: number) => ({
    ...baseAction,
    kind: 'spawnAgent',
    goal: marker(`worker-goal-${n}`),
    role: 'investigate',
    scope: {
      workspaceRoots: [join(root, 'workspace')],
      effects: ['readFile', 'shell'],
      tools: ['readFile', 'shell'],
      rev: 1,
    },
  });
  const joinWorker = (n: number) => ({ ...baseAction, kind: 'joinAgent', agentId: workerId(n) });
  const actions = [
    ...shells,
    read(sample),
    read(missing),
    plugin('echo', { text: pluginText }),
    plugin('readText', { path: join(root, 'workspace', missing) }),
    spawn(1),
    joinWorker(1),
    spawn(2),
    joinWorker(2),
    done,
  ];
  const workerActions = [read(sample), ...shells, done];
  const prompts: string[] = [];
  let main = 0;
  let worker = 0;
  let summaries = 0;
  let hungResponse: ServerResponse | undefined;
  const server = createServer(async (req, res) => {
    const path = req.url ?? '';
    try {
      if (req.method === 'GET' && /^\/(main|worker)\/v1\/models$/u.test(path)) {
        assert.equal(req.headers.authorization, `Bearer ${key}`);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: modelId, context_window: 131_072 }] }));
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      if (path.endsWith('/v1/chat/completions')) {
        assert.equal(req.headers.authorization, `Bearer ${key}`);
        prompts.push(body);
        const { messages } = JSON.parse(body) as { messages: { role: string }[] };
        let action: (typeof actions)[number] | string | undefined;
        if (path.startsWith('/worker/')) {
          action = workerActions[worker++];
        } else if (messages.some(({ role }) => role === 'system')) {
          action = full ? actions[main++] : done;
        } else {
          action = summaries++ === 0 ? summaryText : '';
        }
        if (action !== undefined) {
          answer(res, action);
        } else {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: marker('provider-error') } }));
        }
        return;
      }
      calls.push({
        path,
        method: req.method,
        contentType: req.headers['content-type'],
        authorization: req.headers.authorization,
        body,
      });
      if (path === '/redirect') res.writeHead(307, { location: '/forbidden' }).end();
      else if (path === '/unavailable') res.writeHead(503).end();
      else if (path === '/hang') hungResponse = res;
      else res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const run = async (env: Record<string, string>) => {
    const home = full ? root : await mkdtemp(join(root, 'process-'));
    // Use a minimal environment and never copy the developer's provider or OTEL configuration.
    const child = exec(
      process.execPath,
      [script, '--fixture', home, url, full ? 'full' : 'short'],
      {
        cwd: home,
        env: { HOME: home, ...env },
        timeout: full ? 12_000 : 5_000,
      },
    );
    let completedBeforeCollectorClosed = false;
    child.child.stdout?.once('data', () => {
      completedBeforeCollectorClosed = hungResponse?.destroyed !== true;
    });
    await child;
    return { home, completedBeforeCollectorClosed };
  };
  return { calls, file, prompts, root, run, url };
}

type Span = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  kind: number;
  status: { code: number };
};
type ExportRequest = { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] };
function exported(bodies: readonly string[]): Span[] {
  assert.ok(bodies.length > 0, 'no OTLP exports');
  const result = bodies.flatMap((body) => {
    assert.ok(!body.includes(privatePrefix), 'OTLP export included fixture content or identifiers');
    const request = JSON.parse(body) as ExportRequest;
    return request.resourceSpans.flatMap((resource) =>
      resource.scopeSpans.flatMap((scope) => scope.spans),
    );
  });
  const ids = new Set<string>();
  for (const span of result) {
    assert.match(span.traceId, /^(?!0{32})[0-9a-f]{32}$/u);
    assert.match(span.spanId, /^(?!0{16})[0-9a-f]{16}$/u);
    assert.ok(!ids.has(span.spanId), 'span ID was reused');
    ids.add(span.spanId);
    assert.match(span.startTimeUnixNano, /^\d{19}$/u);
    assert.match(span.endTimeUnixNano, /^\d{19}$/u);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    assert.equal(span.kind, 1);
    assert.ok(span.status.code === 1 || span.status.code === 2);
  }
  for (const child of result.filter((span) => span.parentSpanId !== undefined)) {
    const parent = result.find((span) => span.spanId === child.parentSpanId);
    assert.ok(parent, `missing parent of ${child.name}`);
    assert.equal(parent.traceId, child.traceId);
    assert.ok(BigInt(parent.startTimeUnixNano) <= BigInt(child.startTimeUnixNano));
  }
  return result;
}

const linux = process.platform === 'linux';
if (process.argv[2] === '--fixture') {
  const [, , , root, url, mode] = process.argv;
  assert.ok(root && url);
  await runFixture(root, url, mode === 'full');
  process.stdout.write('business completed\n');
} else {
  test('writes content-free OTLP to a local file through real model, host, worker and MCP paths', {
    skip: !linux,
  }, async (t) => {
    const f = await fixture(t, true);
    await f.run({
      CAPYAGENT_OTEL_ENABLED: '1',
      CAPYAGENT_OTEL_FILE: f.file,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${f.url}/forbidden`,
    });
    assert.equal(f.calls.length, 0);
    assert.ok(f.prompts.some((body) => body.includes(marker('prompt'))));
    assert.ok(f.prompts.some((body) => body.includes(content)));
    assert.ok(f.prompts.some((body) => body.includes(marker('worker-goal-1'))));
    assert.ok(f.prompts.some((body) => body.includes(marker('history-goal'))));
    assert.equal(
      (await stat(f.file)).mode & 0o077,
      0,
      'new trace file grants group/other permissions',
    );
    const spans = exported((await readFile(f.file, 'utf8')).trimEnd().split('\n'));
    const roots = spans.filter((span) => span.name === 'capyagent.run');
    assert.equal(roots.length, 2);
    const [root, other] = roots;
    assert.ok(root && other);
    assert.notEqual(root.traceId, other.traceId);
    assert.ok(roots.every((span) => span.parentSpanId === undefined));
    assert.deepEqual(roots.map((span) => span.status.code).sort(), [1, 2]);
    const standalone = spans.filter(
      (span) => span.parentSpanId === undefined && span.name !== 'capyagent.run',
    );
    assert.deepEqual(
      standalone.map((span) => [span.name, span.status.code]),
      [['capyagent.model.summarize', 2]],
    );
    const children = (parent: Span, name: string) =>
      spans.filter((span) => span.parentSpanId === parent.spanId && span.name === name);
    const mainRun = roots.find((span) => span.status.code === 1);
    const failedRun = roots.find((span) => span.status.code === 2);
    assert.ok(mainRun && failedRun);
    assert.equal(children(mainRun, 'capyagent.model.act').length, 9 + shells.length);
    assert.deepEqual(
      children(mainRun, 'capyagent.model.summarize').map((span) => span.status.code),
      [1],
    );
    assert.deepEqual(
      children(failedRun, 'capyagent.model.act').map((span) => span.status.code),
      [2],
    );
    const tools = children(mainRun, 'capyagent.tool');
    assert.deepEqual(
      tools
        .slice(shells.length)
        .map((span) => span.status.code)
        .sort(),
      [1, 1, 1, 1, 1, 2, 2, 2],
    );
    const parentsOf = (name: string) =>
      spans
        .filter((span) => span.name === name)
        .map((span) => {
          assert.ok(tools.some((tool) => tool.spanId === span.parentSpanId));
          return span;
        });
    assert.deepEqual(
      parentsOf('capyagent.plugin')
        .map((span) => span.status.code)
        .sort(),
      [1, 2],
    );
    const workers = parentsOf('capyagent.worker');
    assert.deepEqual(workers.map((span) => span.status.code).sort(), [1, 2]);
    const complete = workers.find((span) => span.status.code === 1);
    const failed = workers.find((span) => span.status.code === 2);
    assert.ok(complete && failed);
    assert.deepEqual(
      children(complete, 'capyagent.model.act').map((span) => span.status.code),
      [1, 1, 1, 1, 1],
    );
    assert.deepEqual(
      {
        work: tools.slice(0, shells.length).map((span) => span.status.code),
        worker: children(complete, 'capyagent.tool').map((span) => span.status.code),
      },
      { work: [2, 2, 1], worker: [1, 2, 2, 1] },
    );
    assert.deepEqual(
      children(failed, 'capyagent.model.act').map((span) => span.status.code),
      [2],
    );
  });

  test('does not export without exact opt-in or with a malformed destination', {
    skip: !linux,
  }, async (t) => {
    const f = await fixture(t);
    const endpoint = `${f.url}/forbidden`;
    const network = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint };
    await f.run({ ...network, CAPYAGENT_OTEL_FILE: f.file });
    await f.run({ ...network, CAPYAGENT_OTEL_ENABLED: 'true' });
    const relative = await f.run({
      ...network,
      CAPYAGENT_OTEL_ENABLED: '1',
      CAPYAGENT_OTEL_FILE: 'relative.ndjson',
    });
    await assert.rejects(access(join(relative.home, 'relative.ndjson')), { code: 'ENOENT' });
    await f.run({
      CAPYAGENT_OTEL_ENABLED: '1',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint.replace('http://', `http://user:${key}@`),
    });
    await f.run({
      CAPYAGENT_OTEL_ENABLED: '1',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}?key=${key}`,
    });
    await f.run({ CAPYAGENT_OTEL_ENABLED: '1', OTEL_EXPORTER_OTLP_ENDPOINT: endpoint });
    await assert.rejects(access(f.file), { code: 'ENOENT' });
    assert.deepEqual(f.calls, []);
  });

  test('posts OTLP JSON locally without auth or redirects and isolates sink failures', {
    skip: !linux,
  }, async (t) => {
    const f = await fixture(t);
    const enabled = { CAPYAGENT_OTEL_ENABLED: '1' };
    for (const path of ['/v1/traces', '/redirect', '/unavailable', '/hang']) {
      const delivery = await f.run({
        ...enabled,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${f.url}${path}`,
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: `Authorization=Bearer ${key}`,
      });
      if (path === '/hang')
        assert.ok(delivery.completedBeforeCollectorClosed, 'run waited for the sink');
    }
    await f.run({
      ...enabled,
      CAPYAGENT_OTEL_FILE: f.root,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${f.url}/forbidden`,
    });
    assert.deepEqual([...new Set(f.calls.map((call) => call.path))].sort(), [
      '/hang',
      '/redirect',
      '/unavailable',
      '/v1/traces',
    ]);
    for (const call of f.calls) {
      assert.equal(call.method, 'POST');
      assert.equal(call.contentType, 'application/json');
      assert.equal(call.authorization, undefined);
    }
    const spans = exported(
      f.calls.filter((call) => call.path === '/v1/traces').map((call) => call.body),
    );
    assert.equal(spans.length, 2);
    const root = spans.find((span) => span.parentSpanId === undefined);
    assert.equal(root?.name, 'capyagent.run');
    assert.ok(
      spans.some(
        (span) => span.name === 'capyagent.model.act' && span.parentSpanId === root?.spanId,
      ),
    );
  });
}
