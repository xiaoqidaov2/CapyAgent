import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import type { RunCheckpoint } from '../../src/contracts/run.js';
import { runCheckpointSchema } from '../../src/contracts/run.js';
import { FileCheckpointStore } from '../../src/core/trace/checkpoint.js';
import { readTrace } from '../../src/core/trace/trace-sink.js';
import { makeCheckpoint, makePendingEffect } from '../trace/fixtures.js';

const CHILD = path.resolve('dist/test/fixtures/resume-child.js');

type ChildResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | undefined;
};

function runChild(mode: 'crash' | 'resume', root: string): ChildResult {
  const result = spawnSync(process.execPath, [CHILD, mode, root], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  const lines = result.stdout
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
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    json,
  };
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-resume-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeCheckpoint(root: string, checkpoint: RunCheckpoint): Promise<void> {
  const parsed = runCheckpointSchema.parse(checkpoint);
  const dir = path.join(root, 'checkpoints', parsed.runId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${parsed.seq}.json`), `${JSON.stringify(parsed)}\n`);
}

/** explore 的运行没有 workflowRef；测试夹具默认是 rerun，这里按真实形状去掉。 */
function exploreCheckpoint(overrides: Partial<RunCheckpoint> = {}): RunCheckpoint {
  const { workflowRef: _workflowRef, ...rest } = makeCheckpoint({
    runId: 'run-40',
    mode: 'explore',
    ...overrides,
  });
  return rest;
}

test('第 2 步后进程终止，重启后从 checkpoint 续跑且不重复派发', async (t) => {
  const root = await tempRoot(t);

  const crashed = runChild('crash', root);
  assert.equal(crashed.status, 23, crashed.stderr);
  assert.deepEqual(crashed.json, { event: 'crash', traceSeq: 2 });

  const crashedTrace = await readTrace(path.join(root, 'traces', 'run-40', 'trace.jsonl'));
  assert.equal(crashedTrace.length, 2);
  const stored = await new FileCheckpointStore(root).read('run-40');
  assert.equal(stored?.traceSeq, 2);

  const resumed = runChild('resume', root);
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  assert.equal(resumed.json?.terminal, 'Done');
  assert.equal(resumed.json?.resumedFrom, 2);
  assert.equal(resumed.json?.steps, 4);
  assert.equal(resumed.json?.modelCalls, 4);
  assert.deepEqual(resumed.json?.dispatched, ['step-003', 'step-004']);
  assert.equal(resumed.json?.clicks, 1);
  assert.deepEqual(resumed.json?.budget, {
    stepsUsed: 4,
    durationMs: 0,
    tokensUsed: 60,
    costUsed: null,
  });

  const trace = await readTrace(path.join(root, 'traces', 'run-40', 'trace.jsonl'));
  assert.equal(trace.length, 4);
  assert.equal(trace[2]?.resumedFrom, 2);
  assert.equal(trace[3]?.resumedFrom, undefined);
  assert.equal(trace[2]?.action.kind, 'tap');
  assert.equal(trace[3]?.action.kind, 'done');
});

test('待确认副作用拒绝恢复，且不产生新 Trace', async (t) => {
  const root = await tempRoot(t);
  await writeCheckpoint(
    root,
    exploreCheckpoint({
      pendingSideEffects: [makePendingEffect({ stepId: 'step-002' })],
    }),
  );

  const resumed = runChild('resume', root);
  assert.equal(resumed.status, 1, resumed.stdout);
  assert.equal(resumed.json?.code, 'RUN_RESUME_BLOCKED');
  const trace = await readTrace(path.join(root, 'traces', 'run-40', 'trace.jsonl'));
  assert.equal(trace.length, 0);
});

test('checkpoint 账本被篡改返回 STORE_CHECKSUM_MISMATCH 并安全停止', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, 'checkpoints', 'run-40', '7.json');
  await writeCheckpoint(root, exploreCheckpoint());
  const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  raw.ledgerHash = '0'.repeat(64);
  await writeFile(file, `${JSON.stringify(raw)}\n`);

  const resumed = runChild('resume', root);
  assert.equal(resumed.status, 1, resumed.stdout);
  assert.equal(resumed.json?.code, 'STORE_CHECKSUM_MISMATCH');
});

test('checkpoint 版本不符返回 WORKFLOW_CHECKPOINT_MISMATCH 并安全停止', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, 'checkpoints', 'run-40', '7.json');
  await writeCheckpoint(root, exploreCheckpoint());
  const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  raw.schemaVersion = 2;
  await writeFile(file, `${JSON.stringify(raw)}\n`);

  const resumed = runChild('resume', root);
  assert.equal(resumed.status, 1, resumed.stdout);
  assert.equal(resumed.json?.code, 'WORKFLOW_CHECKPOINT_MISMATCH');
});
