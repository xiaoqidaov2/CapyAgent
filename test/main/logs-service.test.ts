import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { parseInvokeResult } from '../../src/contracts/ipc.js';
import { LocalLogReader } from '../../src/core/logs/log-reader.js';
import { createRouter } from '../../src/main/ipc/router.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import { IpcLog } from '../../src/main/services/ipc-log.js';
import { RealGuiService } from '../../src/main/services/real-service.js';

/**
 * 日志只读通道的主进程落点（Issue #42）。
 *
 * 真实服务在临时数据根上验证：登记文件可列可读；越界路径、符号链接、超大文件被拒；
 * 缺失文件与截断语义明确。路由层用真实服务走一遍信封与 Zod 出口。
 */

const SINK: EventSink = { runEvent: () => undefined, capabilityEvent: () => undefined };
const CLOCK = { now: () => 1_767_000_000_000 };

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-logs-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function service(root: string): RealGuiService {
  return new RealGuiService({ sink: SINK, dataRoot: root, clock: CLOCK });
}

async function seed(root: string): Promise<void> {
  await writeFile(path.join(root, 'settings-audit.jsonl'), 'a\nb\nc\nd\ne\n', 'utf8');
  await writeFile(path.join(root, 'schedule-history.jsonl'), '{}\n', 'utf8');
  await mkdir(path.join(root, 'traces', 'run-1'), { recursive: true });
  await writeFile(path.join(root, 'traces', 'run-1', 'trace.jsonl'), '{"seq":1}\n', 'utf8');
  await mkdir(path.join(root, 'candidates', 'cand-1'), { recursive: true });
  await writeFile(path.join(root, 'candidates', 'cand-1', 'audit.jsonl'), '{"at":1}\n', 'utf8');
  await mkdir(path.join(root, 'publish-audits', 'workflow.daily'), { recursive: true });
  await writeFile(
    path.join(root, 'publish-audits', 'workflow.daily', '1.0.0.json'),
    '{}\n',
    'utf8',
  );
}

function codeOf(error: unknown): string | undefined {
  return error instanceof CapyAgentError ? error.code : undefined;
}

function failureCode(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  if (!('ok' in raw) || raw.ok !== false) return undefined;
  if (!('code' in raw) || typeof raw.code !== 'string') return undefined;
  return raw.code;
}

test('logs:list 只列登记文件，并按 area 过滤', async (t) => {
  const root = await tempRoot(t);
  await seed(root);
  const gui = service(root);
  const all = await gui.listLogs({});
  assert.deepEqual(all.map((file) => [file.fileId, file.area]).sort(), [
    ['candidates/cand-1/audit.jsonl', 'candidate'],
    ['publish-audits/workflow.daily/1.0.0.json', 'publish'],
    ['schedule-history.jsonl', 'schedule'],
    ['settings-audit.jsonl', 'settings'],
    ['traces/run-1/trace.jsonl', 'trace'],
  ]);
  const traces = await gui.listLogs({ area: 'trace' });
  assert.deepEqual(
    traces.map((file) => file.fileId),
    ['traces/run-1/trace.jsonl'],
  );
  assert.equal(
    all.every((file) => file.bytes >= 0),
    true,
  );
});

test('logs:read 返回尾部行并标记截断', async (t) => {
  const root = await tempRoot(t);
  await seed(root);
  const gui = service(root);
  const got = await gui.readLog({ fileId: 'settings-audit.jsonl', maxLines: 2 });
  assert.deepEqual(got.lines, ['d', 'e']);
  assert.equal(got.truncated, true);
  assert.equal(got.area, 'settings');
  assert.equal(got.bytes, 10);

  const whole = await gui.readLog({ fileId: 'settings-audit.jsonl' });
  assert.deepEqual(whole.lines, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(whole.truncated, false);
});

test('logs:read 单行超过 2000 字符时按上限裁剪', async (t) => {
  const root = await tempRoot(t);
  await writeFile(path.join(root, 'skill-selection.jsonl'), `${'x'.repeat(3000)}\n`, 'utf8');
  const gui = service(root);
  const got = await gui.readLog({ fileId: 'skill-selection.jsonl' });
  assert.equal(got.lines.length, 1);
  assert.equal(got.lines[0]?.length, 2000);
});

test('路径围栏拒绝越界、绝对路径、反斜杠与未登记文件', async (t) => {
  const root = await tempRoot(t);
  await seed(root);
  const outside = path.join(root, '..', `outside-${path.basename(root)}.log`);
  await writeFile(outside, 'secret\n', 'utf8');
  t.after(async () => {
    await rm(outside, { force: true });
  });
  const gui = service(root);
  const denied = [
    '../outside.log',
    'traces/../settings-audit.jsonl',
    'traces/run-1/../../outside.log',
    'C:/Users/me/secret.txt',
    'traces\\run-1\\trace.jsonl',
    'secret.txt',
    'traces/run-1/other.log',
  ];
  for (const fileId of denied) {
    await assert.rejects(
      () => gui.readLog({ fileId }),
      (error: unknown) => codeOf(error) === ERROR.LOG_PATH_DENIED,
      `未拒绝：${fileId}`,
    );
  }
});

test('目录链接不能把读取带出数据根（realpath 二次围栏）', async (t) => {
  const root = await tempRoot(t);
  const outsideDir = path.join(root, '..', `outside-${path.basename(root)}`);
  await mkdir(outsideDir, { recursive: true });
  await writeFile(path.join(outsideDir, 'trace.jsonl'), 'secret\n', 'utf8');
  await mkdir(path.join(root, 'traces'), { recursive: true });
  try {
    await symlink(
      outsideDir,
      path.join(root, 'traces', 'run-link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch {
    t.diagnostic('当前环境不能创建目录链接，跳过');
    await rm(outsideDir, { recursive: true, force: true });
    return;
  }
  t.after(async () => {
    await rm(outsideDir, { recursive: true, force: true });
  });
  const gui = service(root);
  await assert.rejects(
    () => gui.readLog({ fileId: 'traces/run-link/trace.jsonl' }),
    (error: unknown) => codeOf(error) === ERROR.LOG_PATH_DENIED,
  );
});

test('超过 1 MiB 的文件被拒；缺失的登记文件返回明确错误', async (t) => {
  const root = await tempRoot(t);
  await writeFile(path.join(root, 'skill-selection.jsonl'), 'x'.repeat(1024 * 1024 + 1), 'utf8');
  const gui = service(root);
  await assert.rejects(
    () => gui.readLog({ fileId: 'skill-selection.jsonl' }),
    (error: unknown) => codeOf(error) === ERROR.LOG_FILE_TOO_LARGE,
  );
  await assert.rejects(
    () => gui.readLog({ fileId: 'traces/run-404/trace.jsonl' }),
    (error: unknown) => codeOf(error) === ERROR.LOG_FILE_NOT_FOUND,
  );
});

test('路由出口：日志响应过 Zod，越界错误回契约信封', async (t) => {
  const root = await tempRoot(t);
  await seed(root);
  const router = createRouter({
    service: service(root),
    register: () => undefined,
    log: () => undefined,
  });

  const listed = parseInvokeResult(
    'capyagent:logs:list',
    await router.dispatch('capyagent:logs:list', {
      requestId: 'r1',
      payload: { area: 'trace' },
    }),
  );
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.deepEqual(
    listed.data.map((file) => [file.fileId, file.area, file.bytes]),
    [['traces/run-1/trace.jsonl', 'trace', 10]],
  );

  const read = parseInvokeResult(
    'capyagent:logs:read',
    await router.dispatch('capyagent:logs:read', {
      requestId: 'r2',
      payload: { fileId: 'settings-audit.jsonl', maxLines: 1 },
    }),
  );
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.deepEqual(read.data.lines, ['e']);
  assert.equal(read.data.truncated, true);

  assert.equal(
    failureCode(
      await router.dispatch('capyagent:logs:read', {
        requestId: 'r3',
        payload: { fileId: '../outside.log' },
      }),
    ),
    ERROR.LOG_PATH_DENIED,
  );
});

test('演示服务返回示例日志，未知文件明确失败', () => {
  const demo = new DemoGuiService(SINK);
  const files = demo.listLogs({});
  assert.equal(files.length >= 2, true);
  assert.equal(demo.listLogs({ area: 'settings' }).length, 1);
  const read = demo.readLog({ fileId: 'settings-audit.jsonl', maxLines: 1 });
  assert.equal(read.lines.length, 1);
  assert.equal(read.area, 'settings');
  assert.throws(
    () => demo.readLog({ fileId: 'traces/missing/trace.jsonl' }),
    (error: unknown) => codeOf(error) === ERROR.LOG_FILE_NOT_FOUND,
  );
});

test('T07: runtime.jsonl 错误日志可通过只读日志读取器按阶段/关联 ID/耗时查询', async (t) => {
  const root = await tempRoot(t);
  const writer = new IpcLog({ dataRoot: root, now: () => 1_767_000_000_000 });
  await writer.ipcError({
    phase: 'dispatch',
    requestId: 'req-1',
    runId: 'run-1',
    agentId: 'agent-1',
    stepId: 'step-1',
    code: 'IPC_PAYLOAD_INVALID',
    durationMs: 15,
  });
  await writer.modelError({
    phase: 'request',
    requestId: 'req-2',
    runId: 'run-1',
    agentId: 'agent-2',
    stepId: 'step-2',
    code: 'MODEL_TIMEOUT',
    durationMs: 300,
  });
  await writer.deviceError({
    phase: 'capture',
    requestId: 'req-3',
    runId: 'run-2',
    agentId: 'agent-1',
    stepId: 'step-3',
    code: 'DEVICE_CAPTURE_FAILED',
    durationMs: 5,
  });
  const reader = new LocalLogReader(root);
  const byRun = await reader.queryRuntime({ runId: 'run-1' });
  assert.deepEqual(
    byRun.map((entry) => entry.requestId),
    ['req-1', 'req-2'],
  );
  const byAgent = await reader.queryRuntime({ agentId: 'agent-1' });
  assert.deepEqual(
    byAgent.map((entry) => entry.requestId),
    ['req-1', 'req-3'],
  );
  const slow = await reader.queryRuntime({ minDurationMs: 100 });
  assert.deepEqual(
    slow.map((entry) => entry.code),
    ['MODEL_TIMEOUT'],
  );
  const byPhase = await reader.queryRuntime({ phase: 'capture' });
  assert.equal(byPhase[0]?.source, 'device');
  // Runtime logs stay outside the area-restricted read-only registry.
  assert.deepEqual(await reader.list({}), []);
});
