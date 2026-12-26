import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { AgentAction } from '../../src/contracts/model.js';
import { readTrace } from '../../src/core/trace/trace-sink.js';

/**
 * `capyagent work` entry smoke (Issue #44): the packaged CLI parses the flags, runs
 * one round without a game exe/profile, and persists a reusable session.
 * The endpoint is a local stub; no vendor or real model is involved.
 */

const ACTIONS: AgentAction[] = [
  {
    kind: 'readFile',
    path: 'package.json',
    sideEffect: 'readOnly',
    reason: 'read the manifest',
  },
  { kind: 'done', expectedPost: [], sideEffect: 'readOnly', reason: 'manifest read' },
];

function respond(res: ServerResponse, action: AgentAction): void {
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

async function startStub(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let calls = 0;
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-chat', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && url.endsWith('/chat/completions')) {
      req.resume();
      req.on('end', () => {
        calls += 1;
        const action = ACTIONS[calls - 1];
        if (action === undefined) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'script exhausted' } }));
          return;
        }
        respond(res, action);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const { promise, resolve: ready } = Promise.withResolvers<{
    baseUrl: string;
    close: () => Promise<void>;
  }>();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    ready({
      baseUrl: `http://127.0.0.1:${port}`,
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
): Promise<{ code: number; stdout: string; stderr: string }> {
  const {
    promise,
    resolve: resolvePromise,
    reject,
  } = Promise.withResolvers<{
    code: number;
    stdout: string;
    stderr: string;
  }>();
  const child = spawn(process.execPath, [resolve('dist/src/cli/index.js'), ...args], {
    cwd: resolve('.'),
    env: { ...process.env, CAPYAGENT_DATA_ROOT: '' },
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
  child.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  return promise;
}

test('capyagent work runs one round without a game profile and records the session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-work-cli-'));
  const workspace = join(root, 'workspace');
  const stub = await startStub();
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(
      join(workspace, 'package.json'),
      '{"name":"cli-work-fixture","version":"1.2.3"}\n',
      'utf8',
    );
    const keyFile = join(root, 'key.txt');
    await writeFile(keyFile, 'stub-key\n', 'utf8');
    const result = await runCli([
      'work',
      '--workspace',
      workspace,
      '--goal',
      'read package.json',
      '--session',
      'cli-session-1',
      '--data-root',
      join(root, 'data'),
      '--base-url',
      stub.baseUrl,
      '--api-key-file',
      keyFile,
      '--model',
      'auto',
    ]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /terminal\s+Done/);
    assert.match(result.stdout, /workspace\s+/);
    assert.match(result.stdout, /cli-session-1/);
    assert.match(result.stdout, /trace\s+/);
    assert.match(result.stdout, /checkpoints\s+/);
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('capyagent work --help prints its own flag list', async () => {
  const result = await runCli(['work', '--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /--workspace <dir>/);
  assert.match(result.stdout, /--session <id>/);
  assert.match(result.stdout, /--resume <runId>/);
  assert.match(result.stdout, /--allow-dangerous/);
});

/* ------------------------------------------------- work --resume (Issue #65) */

type ResumeStub = {
  baseUrl: string;
  setPhase(phase: 'crash' | 'resume'): void;
  /** Resolves once the third decision call is being held unanswered. */
  heldCall: Promise<void>;
  close(): Promise<void>;
};

/**
 * Serves the first two decisions, then holds the third call until the process
 * is killed. After the test flips to `resume`, the held slot serves step 3.
 */
function startResumeStub(script: readonly AgentAction[]): Promise<ResumeStub> {
  let served = 0;
  let phase: 'crash' | 'resume' = 'crash';
  const { promise: heldCall, resolve: onHeldCall } = Promise.withResolvers<void>();
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-chat', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && url.endsWith('/chat/completions')) {
      req.resume();
      req.on('end', () => {
        if (phase === 'crash' && served >= 2) {
          onHeldCall();
          return;
        }
        const action = script[served];
        if (action === undefined) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'script exhausted' } }));
          return;
        }
        served += 1;
        respond(res, action);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const { promise, resolve: ready } = Promise.withResolvers<ResumeStub>();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    ready({
      baseUrl: `http://127.0.0.1:${port}`,
      setPhase: (next) => {
        phase = next;
      },
      heldCall,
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

type RunningCli = { child: ChildProcess; done: Promise<{ code: number; stderr: string }> };

function startCli(args: readonly string[]): RunningCli {
  const child = spawn(process.execPath, [resolve('dist/src/cli/index.js'), ...args], {
    cwd: resolve('.'),
    env: { ...process.env, CAPYAGENT_DATA_ROOT: '' },
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<{ code: number; stderr: string }>((resolveDone) => {
    child.on('close', (code) => resolveDone({ code: code ?? 1, stderr }));
  });
  return { child, done };
}

/** Wait until the newest checkpoint of any run records at least `steps` steps. */
async function waitForCheckpoint(
  dataRoot: string,
  steps: number,
  timeoutMs = 60_000,
): Promise<{ runId: string }> {
  const root = join(dataRoot, 'checkpoints');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runIds = await readdir(root).catch(() => [] as string[]);
    for (const runId of runIds) {
      const directory = join(root, runId);
      const entries = await readdir(directory).catch(() => [] as string[]);
      const seqs = entries
        .map((entry) => /^(\d+)\.json$/.exec(entry)?.[1])
        .filter((seq): seq is string => seq !== undefined)
        .sort((left, right) => Number(left) - Number(right));
      const newest = seqs.at(-1);
      if (newest === undefined) continue;
      // A checkpoint file can be pruned/renamed under the poll on Windows;
      // treat a vanished or torn read as "not there yet", not a failure.
      const raw = await readFile(join(directory, `${newest}.json`), 'utf8')
        .then((text) => JSON.parse(text) as { budget?: { stepsUsed?: number }; traceSeq?: number })
        .catch(() => undefined);
      if (raw === undefined) continue;
      if ((raw.budget?.stepsUsed ?? 0) >= steps && (raw.traceSeq ?? 0) >= steps) {
        return { runId };
      }
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`no checkpoint reached ${steps} step(s) under ${root}`);
}

test('capyagent work --resume 从第 2 步 checkpoint 续跑且不重复派发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-work-resume-cli-'));
  const workspace = join(root, 'workspace');
  const dataRoot = join(root, 'data');
  const script: AgentAction[] = [
    { kind: 'readFile', path: 'a.txt', sideEffect: 'readOnly', reason: 'read a' },
    { kind: 'readFile', path: 'b.txt', sideEffect: 'readOnly', reason: 'read b' },
    { kind: 'readFile', path: 'c.txt', sideEffect: 'readOnly', reason: 'read c' },
    { kind: 'done', expectedPost: [], sideEffect: 'readOnly', reason: 'all three read' },
  ];
  const stub = await startResumeStub(script);
  try {
    await mkdir(workspace, { recursive: true });
    for (const file of ['a.txt', 'b.txt', 'c.txt']) {
      await writeFile(join(workspace, file), `${file}\n`, 'utf8');
    }
    const keyFile = join(root, 'key.txt');
    await writeFile(keyFile, 'stub-key\n', 'utf8');
    const baseArgs = [
      'work',
      '--workspace',
      workspace,
      '--goal',
      'read the three files',
      '--session',
      'cli-resume-65',
      '--data-root',
      dataRoot,
      '--base-url',
      stub.baseUrl,
      '--api-key-file',
      keyFile,
      '--model',
      'auto',
    ];

    const first = startCli(baseArgs);
    const { runId } = await waitForCheckpoint(dataRoot, 2);
    // Kill only once step 2 is committed AND the step-3 decision call is
    // in flight, so the crash point is deterministic on slow runners too.
    await stub.heldCall;
    first.child.kill('SIGKILL');
    await first.done;

    stub.setPhase('resume');
    const resumed = await runCli([...baseArgs, '--resume', runId]);
    assert.equal(resumed.code, 0, resumed.stderr || resumed.stdout);
    assert.match(resumed.stdout, /terminal\s+Done/);
    assert.match(resumed.stdout, new RegExp(`runId\\s+${runId}`));
    assert.match(resumed.stdout, /resumedFrom\s+2/);
    assert.match(resumed.stdout, /steps\s+4/);
    assert.match(resumed.stdout, /modelCalls\s+4/);

    const trace = await readTrace(join(dataRoot, 'traces', runId, 'trace.jsonl'));
    assert.equal(trace.length, 4);
    assert.equal(trace[2]?.resumedFrom, 2);
    assert.equal(trace[3]?.resumedFrom, undefined);
    assert.deepEqual(
      trace.map((step) => step.action.kind),
      ['readFile', 'readFile', 'readFile', 'done'],
    );

    const sessionFile = JSON.parse(
      await readFile(join(dataRoot, 'work', 'sessions.json'), 'utf8'),
    ) as {
      sessions: {
        sessionId: string;
        items: { kind: string }[];
        runs: { runId: string }[];
      }[];
    };
    const session = sessionFile.sessions.find((entry) => entry.sessionId === 'cli-resume-65');
    assert.ok(session !== undefined);
    assert.equal(session.items.filter((item) => item.kind === 'user_goal').length, 1);
    assert.equal(session.items.filter((item) => item.kind === 'agent_conclusion').length, 1);
    assert.deepEqual(
      session.runs.map((run) => run.runId),
      [runId],
    );
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('capyagent work --resume 缺值给出用法错误', async () => {
  const result = await runCli(['work', '--workspace', '.', '--goal', 'x', '--resume']);
  assert.equal(result.code, 2, result.stdout);
  assert.match(result.stderr, /--resume needs a value/);
});
