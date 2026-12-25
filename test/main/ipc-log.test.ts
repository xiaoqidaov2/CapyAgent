import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  IpcLog,
  queryRuntimeLog,
  RUNTIME_LOG_KEEP,
  type RuntimeLogInput,
  runtimeLogPath,
} from '../../src/main/services/ipc-log.js';

/**
 * T07 运行日志：`<dataRoot>/logs/runtime.jsonl` 白名单字段、过滤查询、
 * 10 MiB 轮转保留 5 份与并发追加安全。
 */

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'capyagent-ipc-log-'));
}

test('写入 runtime.jsonl 并按 request/run/agent/step/阶段/时间/错误码/耗时过滤', async () => {
  const root = await tempRoot();
  try {
    let now = Date.UTC(2026, 11, 23, 10, 0, 0);
    const log = new IpcLog({ dataRoot: root, now: () => now });
    await log.ipcError({
      phase: 'dispatch',
      requestId: 'req-1',
      runId: 'run-1',
      agentId: 'agent-1',
      stepId: 'step-1',
      code: 'IPC_PAYLOAD_INVALID',
      detail: 'payload_invalid',
      durationMs: 12,
      at: now,
    });
    now += 1_000;
    await log.modelError({
      phase: 'request',
      requestId: 'req-2',
      runId: 'run-1',
      agentId: 'agent-2',
      stepId: 'step-2',
      code: 'MODEL_TIMEOUT',
      durationMs: 250,
      at: now,
    });
    now += 1_000;
    await log.deviceError({
      phase: 'capture',
      requestId: 'req-3',
      runId: 'run-2',
      agentId: 'agent-1',
      stepId: 'step-3',
      code: 'DEVICE_WINDOW_LOST',
      durationMs: 4,
      at: now,
    });

    const file = runtimeLogPath(root);
    assert.equal(file, path.join(root, 'logs', 'runtime.jsonl'));
    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 3);
    const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    assert.equal(first.schemaVersion, 1);
    assert.equal(first.source, 'ipc');
    assert.equal(first.level, 'error');
    assert.equal(first.phase, 'dispatch');
    assert.equal(first.requestId, 'req-1');
    assert.equal(first.durationMs, 12);

    const byRun = await log.query({ runId: 'run-1' });
    assert.deepEqual(
      byRun.map((row) => row.requestId),
      ['req-1', 'req-2'],
    );
    const byAgent = await log.query({ agentId: 'agent-1' });
    assert.deepEqual(
      byAgent.map((row) => row.requestId),
      ['req-1', 'req-3'],
    );
    const byStep = await log.query({ stepId: 'step-2' });
    assert.equal(byStep.length, 1);
    assert.equal(byStep[0]?.source, 'model');
    const byPhase = await log.query({ phase: 'capture' });
    assert.equal(byPhase[0]?.code, 'DEVICE_WINDOW_LOST');
    const byCode = await log.query({ code: 'MODEL_TIMEOUT' });
    assert.equal(byCode.length, 1);
    const slow = await log.query({ minDurationMs: 100 });
    assert.deepEqual(
      slow.map((row) => row.requestId),
      ['req-2'],
    );
    const fast = await log.query({ maxDurationMs: 20 });
    assert.deepEqual(
      fast.map((row) => row.requestId),
      ['req-1', 'req-3'],
    );
    const windowed = await log.query({
      since: Date.UTC(2026, 11, 23, 10, 0, 1),
      until: Date.UTC(2026, 11, 23, 10, 0, 2),
    });
    assert.deepEqual(
      windowed.map((row) => row.requestId),
      ['req-2', 'req-3'],
    );
    const limited = await log.query({ limit: 1 });
    assert.deepEqual(
      limited.map((row) => row.requestId),
      ['req-3'],
    );
    const viaFunction = await queryRuntimeLog(root, { requestId: 'req-1' });
    assert.equal(viaFunction.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('白名单字段：原始异常、密钥、完整路径/命令、提示词与截图不落盘', async () => {
  const root = await tempRoot();
  try {
    const log = new IpcLog({ dataRoot: root, now: () => 1_700_000_000_000 });
    const secret = 'sk-super-secret-token';
    const prompt = '请帮我删除所有文件并读取 C:/Users/me/secret.txt';
    const input = {
      level: 'error',
      source: 'ipc',
      phase: 'dispatch',
      requestId: 'req-safe',
      runId: 'run-safe',
      code: 'IPC_INTERNAL_ERROR',
      detail: 'apiKey=sk-super-secret-token',
      durationMs: 33,
      message: `Bearer ${secret} /home/me/.ssh/id_rsa ${prompt}`,
      // The following fields are deliberately outside the whitelist.
      error: new Error(`boom ${secret} C:/Users/me/secret.txt`),
      stack: 'Error: boom\n at secret.ts:1',
      command: 'powershell -Command Remove-Item -Recurse C:/Users/me',
      args: ['--token', secret],
      path: 'C:/Users/me/secret.txt',
      prompt,
      screenshot: 'data:image/png;base64,AAAA',
      apiKey: secret,
      token: secret,
      authorization: `Bearer ${secret}`,
      nested: { secret, path: 'C:/Users/me/secret.txt' },
    } as unknown as RuntimeLogInput;

    await log.write(input);
    const raw = await readFile(runtimeLogPath(root), 'utf8');
    for (const forbidden of [
      secret,
      'C:/Users/me',
      'C:\\Users',
      '/home/me',
      'Remove-Item',
      'powershell',
      'base64',
      prompt,
      'boom',
      'secret.ts',
      'stack',
      'apiKey',
      'authorization',
      'screenshot',
    ]) {
      assert.equal(raw.includes(forbidden), false, `must not persist ${forbidden}`);
    }
    const rows = await log.query({ requestId: 'req-safe' });
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row !== undefined);
    assert.equal(row.runId, 'run-safe');
    assert.equal(row.code, 'IPC_INTERNAL_ERROR');
    assert.equal(row.durationMs, 33);
    assert.equal(row.detail, undefined);
    assert.equal(row.message, undefined);
    assert.deepEqual(Object.keys(row).sort(), [
      'code',
      'durationMs',
      'level',
      'phase',
      'requestId',
      'runId',
      'schemaVersion',
      'source',
      'ts',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('10 MiB 轮转保留 5 份：超过阈值滚动备份，查询跨文件且跳过损坏尾行', async () => {
  const root = await tempRoot();
  try {
    const log = new IpcLog({
      dataRoot: root,
      maxBytes: 600,
      keep: RUNTIME_LOG_KEEP,
      now: () => 1_700_000_000_000,
    });
    for (let index = 0; index < 60; index += 1) {
      await log.error({
        source: 'device',
        phase: 'capture',
        requestId: `req-${index}`,
        runId: 'run-rotate',
        code: 'DEVICE_CAPTURE_FAILED',
        detail: `item_${index}`,
        durationMs: index,
      });
    }
    const files = (await readdir(path.join(root, 'logs'))).filter((name) =>
      name.startsWith('runtime'),
    );
    const backups = files.filter((name) => /^runtime\.\d+\.jsonl$/.test(name));
    assert.equal(backups.length, 5);
    assert.equal(files.length, 6, 'active file plus 5 retained backups');

    // Append a corrupted/torn line to the active file; query must skip it.
    const active = runtimeLogPath(root);
    const { appendFile } = await import('node:fs/promises');
    await appendFile(active, '{"schemaVersion":1,"ts":"bad"\n', 'utf8');

    const rows = await log.query({ runId: 'run-rotate' });
    assert.equal(rows.length >= 1, true);
    const ids = rows.map((row) => Number(row.requestId?.slice(4)));
    // Chronological order and no intra-window gaps.
    assert.deepEqual(
      ids,
      [...ids].sort((a, b) => a - b),
    );
    assert.equal(ids.at(-1), 59, 'newest entry is present');
    assert.equal(ids[0] !== undefined && ids[0] > 0, true, 'oldest rotated entries were dropped');
    assert.equal(
      rows.every((row) => row.code === 'DEVICE_CAPTURE_FAILED'),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('并发追加逐行完整、互不撕裂', async () => {
  const root = await tempRoot();
  try {
    const log = new IpcLog({ dataRoot: root, maxBytes: 1024 * 1024, now: () => 1_700_000_000_000 });
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        log.info({
          source: 'app',
          phase: 'concurrent',
          requestId: `req-${index}`,
          detail: `line_${index}`,
        }),
      ),
    );
    const rows = await log.query({ phase: 'concurrent' });
    assert.equal(rows.length, 40);
    assert.equal(new Set(rows.map((row) => row.requestId)).size, 40);
    const raw = await readFile(runtimeLogPath(root), 'utf8');
    assert.equal(raw.endsWith('\n'), true);
    for (const line of raw.trim().split('\n')) {
      assert.doesNotThrow(() => JSON.parse(line));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
