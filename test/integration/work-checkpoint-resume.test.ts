import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import type { AgentAction } from '../../src/contracts/model.js';
import type { RunCheckpoint } from '../../src/contracts/run.js';
import { runCheckpointSchema } from '../../src/contracts/run.js';
import { readTrace } from '../../src/core/trace/trace-sink.js';
import { makePendingEffect } from '../trace/fixtures.js';

const CHILD = path.resolve('dist/test/fixtures/work-resume-child.js');
const RUN_ID = 'run-65';

const SCRIPT: AgentAction[] = [
  { kind: 'readFile', path: 'a.txt', sideEffect: 'readOnly', reason: 'read a' },
  { kind: 'readFile', path: 'b.txt', sideEffect: 'readOnly', reason: 'read b' },
  { kind: 'readFile', path: 'c.txt', sideEffect: 'readOnly', reason: 'read c' },
  { kind: 'done', expectedPost: [], sideEffect: 'readOnly', reason: 'all three read' },
];

type Stub = {
  baseUrl: string;
  setPhase(phase: 'crash' | 'resume'): void;
  close(): Promise<void>;
};

function sseAction(res: ServerResponse, action: AgentAction): void {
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
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function startStub(): Promise<Stub> {
  let served = 0;
  let phase: 'crash' | 'resume' = 'crash';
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
        // The crash child is killed at the step-2 checkpoint; holding its next
        // decision keeps it parked there until the parent sends the signal.
        if (phase === 'crash' && served >= 2) return;
        const action = SCRIPT[served];
        if (action === undefined) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'script exhausted' } }));
          return;
        }
        served += 1;
        sseAction(res, action);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const { promise, resolve } = Promise.withResolvers<Stub>();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({
      baseUrl: `http://127.0.0.1:${port}`,
      setPhase: (next) => {
        phase = next;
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

type ChildResult = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | undefined;
};

function spawnChild(
  mode: 'crash' | 'resume',
  root: string,
  workspace: string,
  baseUrl: string,
): ChildProcess {
  return spawn(process.execPath, [CHILD, mode, root, workspace, baseUrl, RUN_ID], {
    timeout: 30_000,
  });
}

function collectChild(child: ChildProcess): Promise<ChildResult> {
  const { promise, resolve: done } = Promise.withResolvers<ChildResult>();
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('error', (error) => {
    stderr += error.message;
  });
  child.on('close', (status, signal) => {
    const lines = stdout
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    const last = lines.at(-1);
    let json: Record<string, unknown> | undefined;
    if (last !== undefined) {
      try {
        json = JSON.parse(last) as Record<string, unknown>;
      } catch {
        json = undefined;
      }
    }
    done({ status, signal, stdout, stderr, json });
  });
  return promise;
}

/** Kill the child as soon as the newest checkpoint records committed step 2. */
async function runCrashChild(
  root: string,
  workspace: string,
  baseUrl: string,
): Promise<ChildResult> {
  const child = spawnChild('crash', root, workspace, baseUrl);
  const finished = collectChild(child);
  await waitForCheckpoint(root, 2);
  child.kill('SIGKILL');
  const result = await finished;
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  return result;
}

async function waitForCheckpoint(root: string, steps: number, timeoutMs = 20_000): Promise<void> {
  const directory = path.join(root, 'checkpoints', RUN_ID);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = await readdir(directory).catch(() => [] as string[]);
    const seqs = entries
      .map((entry) => /^(\d+)\.json$/.exec(entry)?.[1])
      .filter((seq): seq is string => seq !== undefined)
      .sort((left, right) => Number(left) - Number(right));
    const newest = seqs.at(-1);
    if (newest !== undefined) {
      const raw = JSON.parse(await readFile(path.join(directory, `${newest}.json`), 'utf8')) as {
        budget?: { stepsUsed?: number };
      };
      if ((raw.budget?.stepsUsed ?? 0) >= steps) return;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  throw new Error(`no checkpoint reached ${steps} step(s) under ${directory}`);
}

function runChild(
  mode: 'crash' | 'resume',
  root: string,
  workspace: string,
  baseUrl: string,
): Promise<ChildResult> {
  return collectChild(spawnChild(mode, root, workspace, baseUrl));
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-work-resume-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function makeWorkspace(root: string): Promise<string> {
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  for (const file of ['a.txt', 'b.txt', 'c.txt']) {
    await writeFile(path.join(workspace, file), `${file}\n`, 'utf8');
  }
  return workspace;
}

async function newestCheckpoint(root: string): Promise<{ file: string; value: RunCheckpoint }> {
  const directory = path.join(root, 'checkpoints', RUN_ID);
  const entries = await readdir(directory);
  const seqs = entries
    .map((entry) => /^(\d+)\.json$/.exec(entry)?.[1])
    .filter((seq): seq is string => seq !== undefined)
    .map(Number)
    .sort((left, right) => left - right);
  const newest = seqs.at(-1);
  assert.ok(newest !== undefined, 'checkpoint directory has no checkpoint');
  const file = path.join(directory, `${newest}.json`);
  const value = runCheckpointSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  return { file, value };
}

async function tamper(
  root: string,
  mutate: (checkpoint: RunCheckpoint) => Record<string, unknown>,
): Promise<void> {
  const { file, value } = await newestCheckpoint(root);
  await writeFile(file, `${JSON.stringify(mutate(value))}\n`);
}

test('work run: 第 2 步后进程终止，重启 --resume 续跑且不重复派发', async (t) => {
  const root = await tempRoot(t);
  const workspace = await makeWorkspace(root);
  const stub = await startStub();
  try {
    await runCrashChild(root, workspace, stub.baseUrl);

    const crashedTrace = await readTrace(path.join(root, 'traces', RUN_ID, 'trace.jsonl'));
    assert.equal(crashedTrace.length, 2);
    const stored = await newestCheckpoint(root);
    assert.equal(stored.value.traceSeq, 2);
    assert.equal(stored.value.budget.stepsUsed, 2);

    stub.setPhase('resume');
    const resumed = await runChild('resume', root, workspace, stub.baseUrl);
    assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
    assert.equal(resumed.json?.terminal, 'Done');
    assert.equal(resumed.json?.steps, 4);
    assert.equal(resumed.json?.modelCalls, 4);
    assert.equal(resumed.json?.resumedFrom, 2);
    assert.deepEqual(resumed.json?.dispatched, ['step-003', 'step-004']);

    const trace = await readTrace(path.join(root, 'traces', RUN_ID, 'trace.jsonl'));
    assert.equal(trace.length, 4);
    assert.equal(trace[2]?.resumedFrom, 2);
    assert.equal(trace[3]?.resumedFrom, undefined);
    assert.deepEqual(
      trace.map((step) => step.action.kind),
      ['readFile', 'readFile', 'readFile', 'done'],
    );
    const final = await newestCheckpoint(root);
    assert.equal(final.value.budget.stepsUsed, 4);
  } finally {
    await stub.close();
  }
});

test('work run: workspace 指纹不符拒绝恢复且不写新 Trace', async (t) => {
  const root = await tempRoot(t);
  const workspace = await makeWorkspace(root);
  const other = path.join(root, 'other-workspace');
  await mkdir(other, { recursive: true });
  const stub = await startStub();
  try {
    await runCrashChild(root, workspace, stub.baseUrl);
    stub.setPhase('resume');
    const resumed = await runChild('resume', root, other, stub.baseUrl);
    assert.equal(resumed.status, 1, resumed.stdout);
    assert.equal(resumed.json?.code, 'WORKFLOW_CHECKPOINT_MISMATCH');
    const trace = await readTrace(path.join(root, 'traces', RUN_ID, 'trace.jsonl'));
    assert.equal(trace.length, 2);
  } finally {
    await stub.close();
  }
});

test('work run: 账本篡改返回 STORE_CHECKSUM_MISMATCH 且安全停止', async (t) => {
  const root = await tempRoot(t);
  const workspace = await makeWorkspace(root);
  const stub = await startStub();
  try {
    await runCrashChild(root, workspace, stub.baseUrl);
    await tamper(root, (checkpoint) => ({ ...checkpoint, ledgerHash: '0'.repeat(64) }));
    stub.setPhase('resume');
    const resumed = await runChild('resume', root, workspace, stub.baseUrl);
    assert.equal(resumed.status, 1, resumed.stdout);
    assert.equal(resumed.json?.code, 'STORE_CHECKSUM_MISMATCH');
    const trace = await readTrace(path.join(root, 'traces', RUN_ID, 'trace.jsonl'));
    assert.equal(trace.length, 2);
  } finally {
    await stub.close();
  }
});

test('work run: 待确认副作用拒绝恢复且不写新 Trace', async (t) => {
  const root = await tempRoot(t);
  const workspace = await makeWorkspace(root);
  const stub = await startStub();
  try {
    await runCrashChild(root, workspace, stub.baseUrl);
    await tamper(root, (checkpoint) => ({
      ...checkpoint,
      pendingSideEffects: [makePendingEffect({ stepId: 'step-002' })],
    }));
    stub.setPhase('resume');
    const resumed = await runChild('resume', root, workspace, stub.baseUrl);
    assert.equal(resumed.status, 1, resumed.stdout);
    assert.equal(resumed.json?.code, 'RUN_RESUME_BLOCKED');
    const trace = await readTrace(path.join(root, 'traces', RUN_ID, 'trace.jsonl'));
    assert.equal(trace.length, 2);
  } finally {
    await stub.close();
  }
});

test('work run: checkpoint 模式不符拒绝恢复', async (t) => {
  const root = await tempRoot(t);
  const workspace = await makeWorkspace(root);
  const stub = await startStub();
  try {
    await runCrashChild(root, workspace, stub.baseUrl);
    await tamper(root, (checkpoint) => ({ ...checkpoint, mode: 'explore' }));
    stub.setPhase('resume');
    const resumed = await runChild('resume', root, workspace, stub.baseUrl);
    assert.equal(resumed.status, 1, resumed.stdout);
    assert.equal(resumed.json?.code, 'WORKFLOW_CHECKPOINT_MISMATCH');
  } finally {
    await stub.close();
  }
});

test('work run: checkpoint 版本不符拒绝恢复', async (t) => {
  const root = await tempRoot(t);
  const workspace = await makeWorkspace(root);
  const stub = await startStub();
  try {
    await runCrashChild(root, workspace, stub.baseUrl);
    await tamper(root, (checkpoint) => ({ ...checkpoint, schemaVersion: 2 }));
    stub.setPhase('resume');
    const resumed = await runChild('resume', root, workspace, stub.baseUrl);
    assert.equal(resumed.status, 1, resumed.stdout);
    assert.equal(resumed.json?.code, 'WORKFLOW_CHECKPOINT_MISMATCH');
  } finally {
    await stub.close();
  }
});
