import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type {
  FileReadResult,
  FileStatResult,
  HostPort,
  LaunchResult,
  ListDirResult,
  PatchResult,
  SearchFilesResult,
  ShellResult,
} from '../../src/contracts/host.js';
import type { AgentAction } from '../../src/contracts/model.js';
import { type LoopDependencies, type LoopRunOptions, runLoop } from '../../src/core/loop/loop.js';
import type { ArtifactStore } from '../../src/core/loop/ports.js';
import {
  type AssertionScript,
  doneAction,
  eventsOfType,
  FakeClock,
  FakeDevice,
  FakeModel,
  type Harness,
  type HarnessOptions,
  makeHarness,
  makeRequest,
} from './fixtures.js';

/**
 * 通用执行层的 Loop 接线测试（TRD §4.4、§5.13）：护栏预检、host 动作 dispatch、
 * 以及「游戏窗口还不存在时也能启动程序」。执行器本身由 host-actions.test.ts 覆盖。
 */

class FakeHost implements HostPort {
  readonly launchCalls: { executable: string; args?: readonly string[] }[] = [];
  readonly shellCalls: { command: string }[] = [];
  readonly readCalls: { path: string; offset?: number; limit?: number }[] = [];
  readonly statCalls: string[] = [];
  readonly patchCalls: { path: string; oldText: string; newText: string }[] = [];
  shellResult: ShellResult = {
    exitCode: 0,
    stdout: 'capyagent\\user',
    stderr: '',
    truncated: false,
    durationMs: 3,
    timedOut: false,
  };
  readContent = 'config-body';
  patchError: Error | undefined;

  async launch(args: {
    executable: string;
    args?: readonly string[];
    cwd?: string;
  }): Promise<LaunchResult> {
    this.launchCalls.push({
      executable: args.executable,
      ...(args.args === undefined ? {} : { args: args.args }),
    });
    return { pid: 4321, executable: args.executable };
  }

  async runShell(args: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
  }): Promise<ShellResult> {
    this.shellCalls.push({ command: args.command });
    return this.shellResult;
  }

  async statPath(args: { path: string }): Promise<FileStatResult> {
    this.statCalls.push(args.path);
    return {
      path: args.path,
      size: Buffer.byteLength(this.readContent, 'utf8'),
      mtimeMs: 1_000,
      isFile: true,
      isDirectory: false,
    };
  }

  async readFile(args: {
    path: string;
    maxBytes?: number;
    offset?: number;
    limit?: number;
  }): Promise<FileReadResult> {
    this.readCalls.push({
      path: args.path,
      ...(args.offset === undefined ? {} : { offset: args.offset }),
      ...(args.limit === undefined ? {} : { limit: args.limit }),
    });
    const lines = this.readContent.split('\n');
    const start = args.offset ?? 0;
    const end = args.limit === undefined ? undefined : start + args.limit;
    const content = lines.slice(start, end).join('\n');
    return {
      content,
      bytes: Buffer.byteLength(content, 'utf8'),
      truncated: end !== undefined && end < lines.length,
      realPath: args.path,
      size: Buffer.byteLength(this.readContent, 'utf8'),
      mtimeMs: 1_000,
      totalLines: lines.length,
      startLine: start + 1,
      endLine: start + lines.slice(start, end).length,
    };
  }

  async writeFile(): Promise<void> {}

  async applyPatch(args: {
    path: string;
    oldText: string;
    newText: string;
    replaceAll?: boolean;
  }): Promise<PatchResult> {
    this.patchCalls.push({ path: args.path, oldText: args.oldText, newText: args.newText });
    if (this.patchError !== undefined) throw this.patchError;
    return { path: args.path, replacements: 1, bytes: 100, mtimeMs: 2_000 };
  }

  async deletePath(args: { path: string }): Promise<{ path: string; kind: 'file' }> {
    return { path: args.path, kind: 'file' };
  }

  async movePath(args: { from: string; to: string }): Promise<{ from: string; to: string }> {
    return args;
  }

  async makeDir(args: { path: string }): Promise<{ path: string; created: boolean }> {
    return { path: args.path, created: true };
  }

  async searchFiles(): Promise<SearchFilesResult> {
    return { matches: [], truncated: false, filesScanned: 0, filesSkipped: 0 };
  }

  async listDir(): Promise<ListDirResult> {
    return { entries: [], truncated: false };
  }

  async osClick(): Promise<void> {}

  async osKey(): Promise<void> {}

  async clipboardRead(): Promise<string> {
    return '';
  }

  async clipboardWrite(): Promise<void> {}
}

class FakeArtifacts implements ArtifactStore {
  readonly writes: { name: string; content: string }[] = [];

  async put(args: {
    runId: string;
    stepId: string;
    name: string;
    content: string;
  }): Promise<{ relPath: string; bytes: number; sha256: string }> {
    this.writes.push({ name: args.name, content: args.content });
    return {
      relPath: `tool-results/${args.runId}/${args.stepId}/${args.name}`,
      bytes: Buffer.byteLength(args.content, 'utf8'),
      sha256: 'a'.repeat(64),
    };
  }
}

const passGoal: HarnessOptions['assertionsPass'] = (assertions) =>
  assertions.every((item) => 'templateId' in item && item.templateId === 'goal');

function deps(
  harness: Harness,
  model: FakeModel,
  host: HostPort | undefined,
  allowedRoots: readonly string[] | undefined,
  artifacts?: ArtifactStore,
): LoopDependencies {
  return {
    ports: harness.ports,
    model,
    device: harness.device,
    observer: {
      read: async () => ({
        anchors: [],
        ocr: [],
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        ledgerDiff: [],
      }),
    },
    ...(host === undefined ? {} : { host }),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(allowedRoots === undefined ? {} : { hostPolicy: { allowedRoots } }),
  };
}

async function run(
  harness: Harness,
  model: FakeModel,
  host: HostPort | undefined,
  roots: readonly string[],
  artifacts?: ArtifactStore,
) {
  const controller = new AbortController();
  const options: LoopRunOptions = { signal: controller.signal };
  return runLoop(deps(harness, model, host, roots, artifacts), makeRequest(), options);
}

/** Goal holds once `ready()` says so; post-conditions always hold. */
function goalWhen(ready: () => boolean): AssertionScript {
  return (assertions) =>
    assertions.every((item) =>
      'templateId' in item && item.templateId === 'goal' ? ready() : item.kind === 'template',
    );
}

function actionStep(action: AgentAction) {
  return { kind: 'action' as const, action };
}

test('launchApp dispatches while no game window exists', async () => {
  const device = new FakeDevice(new FakeClock(), { window: { windowExists: false } });
  const harness = makeHarness({ device, assertionsPass: passGoal });
  const host = new FakeHost();
  const launch: AgentAction = {
    kind: 'launchApp',
    executable: 'C:\\Games\\CapyAgent\\game.exe',
    args: ['-launch'],
    sideEffect: 'reversible',
    reason: 'open the game',
  };
  const model = new FakeModel([actionStep(launch)]);
  const result = await run(harness, model, host, []);

  assert.equal(result.terminal, 'Done');
  assert.deepEqual(host.launchCalls, [
    { executable: 'C:\\Games\\CapyAgent\\game.exe', args: ['-launch'] },
  ]);
  const dispatched = eventsOfType(harness.recorded.events, 'action.dispatched');
  assert.equal(dispatched.length, 1);
  // 启动程序默认需要逐次授权（TRD §5.13）。
  assert.equal(harness.recorded.authRequests.length, 1);
  assert.equal(harness.recorded.authRequests[0]?.sideEffect, 'reversible');
});

test('a readFile outside every allowed root is rejected before dispatch', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const read: AgentAction = {
    kind: 'readFile',
    path: 'C:\\Windows\\win.ini',
    sideEffect: 'readOnly',
    reason: 'read a config',
  };
  const model = new FakeModel([actionStep(read)]);
  const result = await run(harness, model, host, ['C:\\AllowedRoot']);

  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.check, 'path_fence');
  assert.equal(rejected[0]?.code, ERROR.DEVICE_PATH_ESCAPE);
  assert.equal(rejected[0]?.detail, 'out_of_root');
  assert.equal(host.readCalls.length, 0, 'rejected file action must never reach the host');
  assert.equal(result.terminal, 'Done');
});

test('a readFile inside an allowed root reaches the host port', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const read: AgentAction = {
    kind: 'readFile',
    path: 'C:\\AllowedRoot\\config.ini',
    sideEffect: 'readOnly',
    reason: 'read a config',
  };
  const model = new FakeModel([actionStep(read)]);
  await run(harness, model, host, ['C:\\AllowedRoot']);

  assert.deepEqual(host.readCalls, [{ path: 'C:\\AllowedRoot\\config.ini' }]);
  assert.equal(harness.recorded.authRequests.length, 0, 'readFile is readOnly');
});

test('a shell command matching a destructive pattern is refused before dispatch', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const shutdown: AgentAction = {
    kind: 'shell',
    command: 'shutdown /s /t 0',
    sideEffect: 'dangerous',
    reason: 'power off',
  };
  const model = new FakeModel([actionStep(shutdown)]);
  await run(harness, model, host, []);

  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected[0]?.check, 'command_policy');
  assert.equal(rejected[0]?.code, ERROR.DEVICE_COMMAND_REFUSED);
  assert.equal(rejected[0]?.detail, 'destructive_pattern');
  assert.equal(host.shellCalls.length, 0);
});

test('shell dispatches through the host port after authorization and records its output', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const whoami: AgentAction = {
    kind: 'shell',
    command: 'whoami',
    sideEffect: 'dangerous',
    reason: 'check the user',
  };
  const model = new FakeModel([actionStep(whoami)]);
  await run(harness, model, host, []);

  assert.deepEqual(host.shellCalls, [{ command: 'whoami' }]);
  assert.equal(harness.recorded.authRequests.length, 1);
  assert.equal(harness.recorded.traceSteps.length, 1);
  assert.equal(harness.recorded.traceSteps[0]?.status, 'success');
});

test('a host action is rejected when the run has no host port wired', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const read: AgentAction = {
    kind: 'readFile',
    path: 'C:\\AllowedRoot\\config.ini',
    sideEffect: 'readOnly',
    reason: 'read a config',
  };
  const model = new FakeModel([actionStep(read)]);
  const controller = new AbortController();
  const options: LoopRunOptions = { signal: controller.signal };
  const result = await runLoop(
    deps(harness, model, undefined, ['C:\\AllowedRoot']),
    makeRequest(),
    options,
  );

  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected[0]?.check, 'tool_whitelist');
  assert.equal(rejected[0]?.code, ERROR.MODEL_TOOL_NOT_ALLOWED);
  assert.equal(host.readCalls.length, 0);
  assert.equal(result.terminal, 'Done');
});

/* ------------------------------------------------- patch / edit primitives */

test('applyPatch carries only the edited lines and asks per step', async () => {
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 2) });
  const host = new FakeHost();
  const patch: AgentAction = {
    kind: 'applyPatch',
    path: 'C:\\AllowedRoot\\big.ts',
    oldText: 'old line 1\nold line 2\nold line 3',
    newText: 'new line 1\nnew line 2\nnew line 3',
    sideEffect: 'dangerous',
    reason: 'change three lines',
  };
  const model = new FakeModel([actionStep(patch), actionStep(doneAction())]);
  const result = await run(harness, model, host, ['C:\\AllowedRoot']);

  assert.equal(result.terminal, 'Done');
  assert.equal(host.patchCalls.length, 1);
  assert.equal(host.patchCalls[0]?.oldText, patch.oldText);
  assert.ok(JSON.stringify(patch).length < 500, 'the action must not contain the whole file');
  assert.equal(harness.recorded.authRequests.length, 1, 'applyPatch is dangerous');
  assert.equal(harness.recorded.traceSteps[0]?.action.kind, 'applyPatch');
});

test('deletePath and movePath each ask for authorization', async () => {
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 3) });
  const host = new FakeHost();
  const remove: AgentAction = {
    kind: 'deletePath',
    path: 'C:\\AllowedRoot\\old.txt',
    sideEffect: 'dangerous',
    reason: 'remove a stale file',
  };
  const move: AgentAction = {
    kind: 'movePath',
    from: 'C:\\AllowedRoot\\a.txt',
    to: 'C:\\AllowedRoot\\b.txt',
    sideEffect: 'dangerous',
    reason: 'rename a file',
  };
  const model = new FakeModel([actionStep(remove), actionStep(move), actionStep(doneAction())]);
  const result = await run(harness, model, host, ['C:\\AllowedRoot']);

  assert.equal(result.terminal, 'Done');
  assert.equal(harness.recorded.authRequests.length, 2);
});

test('makeDir and searchFiles need no authorization', async () => {
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 3) });
  const host = new FakeHost();
  const mkdir: AgentAction = {
    kind: 'makeDir',
    path: 'C:\\AllowedRoot\\out',
    sideEffect: 'reversible',
    reason: 'create an output directory',
  };
  const search: AgentAction = {
    kind: 'searchFiles',
    path: 'C:\\AllowedRoot',
    glob: '**/*.ts',
    pattern: 'TODO',
    sideEffect: 'readOnly',
    reason: 'find TODOs',
  };
  const model = new FakeModel([actionStep(mkdir), actionStep(search), actionStep(doneAction())]);
  const result = await run(harness, model, host, ['C:\\AllowedRoot']);

  assert.equal(result.terminal, 'Done');
  assert.equal(harness.recorded.authRequests.length, 0);
});

/* ----------------------------------------------------- result channel */

test('a repeated read with the same mtime and size hits the cache', async () => {
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 3) });
  const host = new FakeHost();
  host.readContent = 'A'.repeat(2000);
  const artifacts = new FakeArtifacts();
  const read: AgentAction = {
    kind: 'readFile',
    path: 'C:\\AllowedRoot\\big.txt',
    sideEffect: 'readOnly',
    reason: 'read the file',
  };
  const model = new FakeModel([actionStep(read), actionStep(read), actionStep(doneAction())]);
  const result = await run(harness, model, host, ['C:\\AllowedRoot'], artifacts);

  assert.equal(result.terminal, 'Done');
  assert.equal(host.readCalls.length, 1, 'the second read must not re-read the file');
  assert.equal(host.statCalls.length, 1, 'only a stat is used for the version check');
  const tool = model.inputs[2]?.package.trajectory.toolResult;
  assert.equal(tool?.cached, true);
  assert.equal(tool?.cacheStepId, 'step-001');
  assert.match(tool?.summary ?? '', /cache hit/);
  assert.equal((tool?.summary ?? '').includes('AAAAAAAAAA'), false, 'content is not resent');
  assert.equal(tool?.artifact?.relPath.endsWith('/step-001/readFile.txt'), true);
  assert.equal(tool?.artifact?.relPath.startsWith('tool-results/run-'), true);
  assert.equal(artifacts.writes.length, 1);
  assert.equal(artifacts.writes[0]?.content.length, 2000);
});

test('shell output keeps the tail where the failed assertion lives', async () => {
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 2) });
  const host = new FakeHost();
  const lines = Array.from({ length: 400 }, (_, index) => `line-${index}`);
  lines.push('AssertionError [ERR_ASSERTION]: expected 1 to equal 2');
  host.shellResult = {
    exitCode: 1,
    stdout: lines.join('\n'),
    stderr: '',
    truncated: false,
    durationMs: 5,
    timedOut: false,
  };
  const artifacts = new FakeArtifacts();
  const shell: AgentAction = {
    kind: 'shell',
    command: 'npm test',
    sideEffect: 'dangerous',
    reason: 'run the tests',
  };
  const model = new FakeModel([actionStep(shell), actionStep(doneAction())]);
  const result = await run(harness, model, host, ['C:\\AllowedRoot'], artifacts);

  assert.equal(result.terminal, 'Done');
  const tool = model.inputs[1]?.package.trajectory.toolResult;
  assert.equal(tool?.ok, true);
  assert.equal(tool?.truncated, true);
  assert.match(tool?.summary ?? '', /AssertionError/);
  assert.equal((tool?.summary ?? '').includes('line-0'), false);
  const artifact = artifacts.writes[0];
  assert.ok(artifact?.content.includes('line-0'));
  assert.ok(artifact?.content.includes('AssertionError'));
});

test('a tool error is fed back to the model instead of killing the run', async () => {
  const harness = makeHarness({ assertionsPass: goalWhen(() => model.calls >= 2) });
  const host = new FakeHost();
  host.patchError = new CapyAgentError(ERROR.DEVICE_PATCH_FAILED, 'oldText was not found', {
    detail: 'patch_not_found',
  });
  const patch: AgentAction = {
    kind: 'applyPatch',
    path: 'C:\\AllowedRoot\\big.ts',
    oldText: 'missing text',
    newText: 'replacement',
    sideEffect: 'dangerous',
    reason: 'change a line',
  };
  const model = new FakeModel([actionStep(patch), actionStep(doneAction())]);
  const result = await run(harness, model, host, ['C:\\AllowedRoot']);

  assert.equal(result.terminal, 'Done');
  const tool = model.inputs[1]?.package.trajectory.toolResult;
  assert.equal(tool?.ok, false);
  assert.equal(tool?.errorCode, ERROR.DEVICE_PATCH_FAILED);
  assert.match(tool?.summary ?? '', /failed/);
  assert.equal(harness.recorded.traceSteps[0]?.status, 'failed');
});
