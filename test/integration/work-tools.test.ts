import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import process from 'node:process';
import test, { after, before } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverToolchain, WorkToolBuildError, WorkToolStore } from '../../src/app/work-tools.js';
import { CAPYAGENT_TOOL_VERSION, type Effect } from '../../src/contracts/effect.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { ProcessRequest, ProcessResult } from '../../src/contracts/host.js';
import type { AuthorizationDecision, AuthorizationGate } from '../../src/core/loop/ports.js';
import { FileArtifactStore } from '../../src/core/trace/artifact-store.js';
import { runProcess } from '../../src/device/windows/process-job.js';

let workspace = '';
let allowed: readonly string[];

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'capyagent-work-tools-'));
  allowed = [process.execPath];
});

after(async () => {
  await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

class RecordingGate implements AuthorizationGate {
  readonly effects: Effect[] = [];
  readonly consumed: string[] = [];
  readonly scopeRev = 7;
  private readonly grants = new Map<string, string>();
  denyKind: string | undefined;

  async request(): Promise<AuthorizationDecision> {
    return { authId: 'legacy', granted: true };
  }

  async authorizeEffect(effect: Effect): Promise<AuthorizationDecision> {
    this.effects.push(effect);
    if (this.denyKind === effect.kind) {
      return { authId: `deny-${this.effects.length}`, granted: false, reason: 'test_denied' };
    }
    const grantId = `grant-${this.effects.length}`;
    this.grants.set(grantId, effect.id);
    return {
      authId: `auth-${this.effects.length}`,
      granted: true,
      grantId,
      effect,
    };
  }

  consumeEffect(grantId: string, effect: Effect): void {
    if (this.grants.get(grantId) !== effect.id) throw new Error('grant not found');
    if (this.consumed.includes(grantId)) throw new Error('grant already consumed');
    this.consumed.push(grantId);
  }
}

type TestRunner = (request: ProcessRequest) => Promise<ProcessResult>;

function makeStore(
  options: {
    readonly authorization?: AuthorizationGate;
    readonly artifacts?: FileArtifactStore;
    readonly runner?: TestRunner;
  } = {},
): WorkToolStore {
  return new WorkToolStore({
    workspaceRoot: workspace,
    allowedExecutables: allowed,
    ...(options.authorization === undefined ? {} : { authorization: options.authorization }),
    ...(options.artifacts === undefined ? {} : { artifacts: options.artifacts }),
    runProcess:
      options.runner ??
      ((request) =>
        runProcess({
          ...request,
          allowedExecutables: allowed,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })),
  });
}

const TSV_INPUT = 'id\tname\tamount\n1\talpha\t10\n2\tbeta\t20\n';

function summarizeSource(fixed: boolean): string {
  const amountIndex = fixed ? 2 : 1;
  return `import { readFileSync, writeFileSync } from 'node:fs';
const [, , input, output] = process.argv;
const lines = readFileSync(input, 'utf8').trim().split(/\\r?\\n/);
const rows = lines.slice(1).map((line) => line.split('\\t'));
const total = rows.reduce((sum, row) => sum + Number(row[${amountIndex}]), 0);
writeFileSync(output, JSON.stringify({ rows: rows.length, total }));
`;
}

const TEST_SOURCE = `import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
const dir = mkdtempSync(path.join(tmpdir(), 'work-tool-test-'));
try {
  const input = path.join(dir, 'in.tsv');
  const output = path.join(dir, 'out.json');
  writeFileSync(input, 'id\\tname\\tamount\\n1\\talpha\\t10\\n2\\tbeta\\t20\\n');
  execFileSync(process.execPath, [path.join(import.meta.dirname, 'summarize.mjs'), input, output]);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), { rows: 2, total: 30 });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`;

test('buildFixRunReuse: fail at test tail, repair, verify, exact output, restart reuse and tamper refusal', async () => {
  // Run tests with the same Node executable; the buggy tool reads the name
  // column so the assertion fails with NaN at the tail.
  const gate = new RecordingGate();
  const toolDir = join(workspace, '.capyagent', 'tools', 'tool-tsv', '1');
  await assert.rejects(
    makeStore({ authorization: gate }).buildTool(
      {
        id: 'tool-tsv',
        version: 1,
        rootId: 'root-a',
        files: {
          'summarize.mjs': summarizeSource(false),
          'test.mjs': TEST_SOURCE,
        },
        outputs: ['summary.json'],
        testArgv: [process.execPath, 'test.mjs'],
        runArgv: [process.execPath, 'summarize.mjs'],
      },
      new AbortController().signal,
    ),
    (error: unknown) => {
      assert.ok(error instanceof WorkToolBuildError);
      assert.equal(error.stage, 'test');
      assert.match(error.tail, /AssertionError|30|NaN/);
      assert.match(error.testsTap, /TAP version 13/);
      return true;
    },
  );
  await assert.rejects(stat(toolDir));
  assert.deepEqual(
    gate.effects.map((effect) => effect.kind),
    ['runProgram', 'writeFile'],
  );
  assert.equal(gate.consumed.length, 1);

  const goodGate = new RecordingGate();
  const store = makeStore({ authorization: goodGate });
  const tool = await store.buildTool({
    id: 'tool-tsv',
    version: 1,
    rootId: 'root-a',
    files: {
      'summarize.mjs': summarizeSource(true),
      'test.mjs': TEST_SOURCE,
    },
    outputs: ['summary.json'],
    effects: ['runProgram'],
    testArgv: [process.execPath, 'test.mjs'],
    runArgv: [process.execPath, 'summarize.mjs'],
  });
  assert.equal(tool.id, 'tool-tsv');
  assert.equal(tool.version, 1);
  assert.equal(tool.rootId, 'root-a');
  assert.match(tool.entryHash, /^[0-9a-f]{64}$/);
  assert.match(tool.lockHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(tool.outputs, ['summary.json']);
  assert.ok(tool.effects.includes('runProgram'));
  assert.ok(tool.effects.includes('writeFile'));
  assert.equal(goodGate.effects.length, 2);
  const [testEffect, publishEffect] = goodGate.effects;
  assert.equal(testEffect?.kind, 'runProgram');
  assert.equal(testEffect?.exeRealPath, await realpath(process.execPath));
  assert.match(testEffect?.exeHash ?? '', /^[0-9a-f]{64}$/);
  assert.deepEqual(testEffect?.argv, ['test.mjs']);
  assert.ok(
    testEffect?.cwdRealPath?.endsWith(path.join('.capyagent', 'tools', 'tool-tsv', '.staging-1')),
  );
  assert.equal(testEffect?.workspace, await realpath(workspace));
  assert.match(testEffect?.envDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(testEffect?.toolVersion, CAPYAGENT_TOOL_VERSION);
  assert.equal(testEffect?.scopeRev, 7);
  assert.match(testEffect?.normalizedArgsHash ?? '', /^[0-9a-f]{64}$/);
  assert.equal(publishEffect?.kind, 'writeFile');
  // resource is the canonical (realpath) form; toolDir may carry a Windows
  // 8.3 short name from tmpdir(), so compare canonical forms.
  assert.equal(publishEffect?.resource, await realpath(toolDir));
  assert.deepEqual(goodGate.consumed, ['grant-1', 'grant-2']);

  for (const name of ['manifest.json', 'tests.tap', 'tree.json', 'restore.json']) {
    const content = await readFile(join(toolDir, name), 'utf8');
    assert.ok(content.length > 0, `${name} must exist`);
  }
  const manifest = JSON.parse(await readFile(join(toolDir, 'manifest.json'), 'utf8')) as {
    entryHash: string;
    lockHash: string;
    files: { path: string }[];
  };
  assert.equal(manifest.entryHash, tool.entryHash);
  assert.equal(manifest.lockHash, tool.lockHash);
  assert.deepEqual(
    manifest.files.map((file) => file.path),
    ['summarize.mjs', 'test.mjs'],
  );

  const verified = await store.verifyTool('tool-tsv', 1);
  assert.equal(verified.ok, true);
  assert.equal(verified.exitCode, 0);
  assert.match(verified.testsTap, /TAP version 13/);
  assert.equal(goodGate.effects.length, 3);
  assert.equal(goodGate.effects[2]?.kind, 'runProgram');
  assert.ok(goodGate.effects[2]?.cwdRealPath?.endsWith(path.join('tool-tsv', '.verify-1')));
  await assert.rejects(stat(join(workspace, '.capyagent', 'tools', 'tool-tsv', '.verify-1')));

  const inputPath = join(workspace, 'sample.tsv');
  const outputPath = join(workspace, 'summary.json');
  await writeFile(inputPath, TSV_INPUT, 'utf8');
  const artifacts = new FileArtifactStore(join(workspace, '.capyagent'));
  const runStore = makeStore({ authorization: goodGate, artifacts });
  const run = await runStore.runTool('tool-tsv', 1, [inputPath, outputPath]);
  assert.equal(run.ok, true);
  assert.equal(run.exitCode, 0);
  assert.equal(run.truncated, false);
  assert.equal(run.tool.entryHash, tool.entryHash);
  assert.equal(run.evidence.entryHash, tool.entryHash);
  assert.equal(run.evidence.lockHash, tool.lockHash);
  assert.deepEqual(JSON.parse(await readFile(outputPath, 'utf8')), { rows: 2, total: 30 });
  assert.equal(goodGate.effects.length, 4);
  const runEffect = goodGate.effects[3]!;
  assert.equal(runEffect.kind, 'runProgram');
  assert.equal(runEffect.cwdRealPath, await realpath(workspace));
  assert.ok(runEffect.argv?.[0]?.endsWith(path.join('tool-tsv', '1', 'summarize.mjs')));
  assert.ok(run.artifact !== undefined);
  assert.equal(run.evidence.artifact?.sha256, run.artifact.sha256);

  // A new store instance (restart) reuses the same version without building or
  // authorizing anything again.
  const restartEffects: Effect[] = [];
  let runnerCalls = 0;
  const restartGate = new RecordingGate();
  const restart = makeStore({
    authorization: restartGate,
    runner: async (request) => {
      runnerCalls += 1;
      return runProcess({ ...request, allowedExecutables: allowed });
    },
  });
  const reused = await restart.buildTool({
    id: 'tool-tsv',
    version: 1,
    rootId: 'root-a',
    files: {
      'summarize.mjs': summarizeSource(true),
      'test.mjs': TEST_SOURCE,
    },
    outputs: ['summary.json'],
    effects: ['runProgram'],
    testArgv: [process.execPath, 'test.mjs'],
    runArgv: [process.execPath, 'summarize.mjs'],
  });
  assert.equal(reused.entryHash, tool.entryHash);
  assert.equal(runnerCalls, 0);
  assert.equal(restartGate.effects.length + restartEffects.length, 0);

  // Tampering with the published entry is rejected before any process/effect.
  const entry = join(toolDir, 'summarize.mjs');
  await writeFile(entry, `${await readFile(entry, 'utf8')}\n// tampered\n`, 'utf8');
  let tamperRunnerCalls = 0;
  const tamperGate = new RecordingGate();
  const tampered = makeStore({
    authorization: tamperGate,
    runner: async (request) => {
      tamperRunnerCalls += 1;
      return runProcess({ ...request, allowedExecutables: allowed });
    },
  });
  await assert.rejects(
    tampered.verifyTool('tool-tsv', 1),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.STORE_CHECKSUM_MISMATCH,
  );
  await assert.rejects(
    tampered.runTool('tool-tsv', 1, [inputPath, outputPath]),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.STORE_CHECKSUM_MISMATCH,
  );
  assert.equal(tamperRunnerCalls, 0);
  assert.equal(tamperGate.effects.length, 0);
});

test('path traversal, unapproved install/network and denied publish leave no effects', async () => {
  const gate = new RecordingGate();
  const store = makeStore({ authorization: gate });
  await assert.rejects(
    store.buildTool({
      id: 'escape-file',
      version: 1,
      files: [{ path: '../escape.txt', content: 'evil' }],
      testArgv: [process.execPath, '-e', '0'],
      runArgv: [process.execPath, '-e', '0'],
    }),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_PATH_ESCAPE,
  );
  assert.equal(gate.effects.length, 0);
  await assert.rejects(stat(join(workspace, 'escape.txt')));

  await assert.rejects(
    store.buildTool({
      id: 'escape-output',
      version: 1,
      files: { 'a.mjs': 'console.log(1)' },
      outputs: ['../escape.txt'],
      testArgv: [process.execPath, 'a.mjs'],
      runArgv: [process.execPath, 'a.mjs'],
    }),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_PATH_ESCAPE,
  );
  assert.equal(gate.effects.length, 0);

  const networkGate = new RecordingGate();
  networkGate.denyKind = 'network';
  const networkStore = makeStore({ authorization: networkGate });
  const marker = join(workspace, 'install-marker.txt');
  await assert.rejects(
    networkStore.buildTool({
      id: 'install-denied',
      version: 1,
      files: { 'a.mjs': 'console.log(1)' },
      installArgv: [
        process.execPath,
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`,
      ],
      testArgv: [process.execPath, 'a.mjs'],
      runArgv: [process.execPath, 'a.mjs'],
    }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.AUTHORIZATION_REQUIRED,
  );
  await assert.rejects(readFile(marker, 'utf8'));
  assert.equal(networkGate.effects[0]?.kind, 'network');
  assert.equal(networkGate.consumed.length, 0);
  await assert.rejects(stat(join(workspace, '.capyagent', 'tools', 'install-denied', '1')));

  const publishGate = new RecordingGate();
  publishGate.denyKind = 'writeFile';
  const publishStore = makeStore({ authorization: publishGate });
  await assert.rejects(
    publishStore.buildTool({
      id: 'publish-denied',
      version: 1,
      files: { 'a.mjs': 'console.log(1)' },
      testArgv: [process.execPath, 'a.mjs'],
      runArgv: [process.execPath, 'a.mjs'],
    }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.AUTHORIZATION_REQUIRED,
  );
  await assert.rejects(stat(join(workspace, '.capyagent', 'tools', 'publish-denied', '1')));
  assert.deepEqual(
    publishGate.effects.map((effect) => effect.kind),
    ['runProgram', 'writeFile'],
  );

  // Build a small tool and reject traversal arguments before authorization/spawn.
  const okGate = new RecordingGate();
  const okStore = makeStore({ authorization: okGate });
  await okStore.buildTool({
    id: 'run-args',
    version: 1,
    files: { 'run.mjs': "console.log('ok')" },
    testArgv: [process.execPath, 'run.mjs'],
    runArgv: [process.execPath, 'run.mjs'],
  });
  const beforeEffects = okGate.effects.length;
  await assert.rejects(
    okStore.runTool('run-args', 1, ['../outside.txt']),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_PATH_ESCAPE,
  );
  await assert.rejects(
    okStore.runTool('run-args', 1, [join(tmpdir(), 'outside-capyagent.txt')]),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_PATH_ESCAPE,
  );
  assert.equal(okGate.effects.length, beforeEffects);
});

test('rollback switches to the previous version and refuses to overwrite user edits', async () => {
  const gate = new RecordingGate();
  const store = makeStore({ authorization: gate });
  const output = join(workspace, 'roll-output.txt');
  const makeSpec = (version: number) => ({
    id: 'tool-roll',
    version,
    files: {
      'run.mjs': `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], ${JSON.stringify(`v${version}`)});\n`,
      'test.mjs': 'process.exit(0);\n',
    },
    outputs: ['roll-output.txt'],
    testArgv: [process.execPath, 'test.mjs'],
    runArgv: [process.execPath, 'run.mjs'],
  });
  const v1 = await store.buildTool(makeSpec(1));
  const r1 = await store.runTool('tool-roll', v1.version, [output]);
  assert.equal(r1.ok, true);
  assert.equal(await readFile(output, 'utf8'), 'v1');
  const v2 = await store.buildTool(makeSpec(2));
  assert.notEqual(v2.entryHash, v1.entryHash);

  // User edits after the v2 build: rollback must refuse, leaving v2 active.
  await writeFile(output, 'user-edit', 'utf8');
  await assert.rejects(
    store.rollbackTool('tool-roll', 1),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.STORE_CHECKSUM_MISMATCH &&
      /changed after build/.test(error.message),
  );
  const activeAfterRefusal = JSON.parse(
    await readFile(join(workspace, '.capyagent', 'tools', 'tool-roll', 'active.json'), 'utf8'),
  ) as { version: number };
  assert.equal(activeAfterRefusal.version, 2);

  await writeFile(output, 'v1', 'utf8');
  const rolled = await store.rollbackTool('tool-roll', 1);
  assert.equal(rolled.fromVersion, 2);
  assert.equal(rolled.toVersion, 1);
  assert.equal(rolled.tool.entryHash, v1.entryHash);
  const active = JSON.parse(
    await readFile(join(workspace, '.capyagent', 'tools', 'tool-roll', 'active.json'), 'utf8'),
  ) as { version: number };
  assert.equal(active.version, 1);
  const runV1 = await store.runTool('tool-roll', 1, [output]);
  assert.equal(runV1.ok, true);
  assert.equal(await readFile(output, 'utf8'), 'v1');
});

test('runTool bounds and redacts large output into a readable evidence artifact', async () => {
  const gate = new RecordingGate();
  const artifacts = new FileArtifactStore(join(workspace, '.capyagent'), {
    readableRoots: [workspace],
  });
  const store = makeStore({ authorization: gate, artifacts });
  const tool = await store.buildTool({
    id: 'tool-loud',
    version: 1,
    files: {
      'loud.mjs': `console.log('x'.repeat(20000) + 'OUTPUT_TAIL');\nconsole.error('Authorization: Bearer topsecrettoken');\n`,
      'test.mjs': 'process.exit(0);\n',
    },
    testArgv: [process.execPath, 'test.mjs'],
    runArgv: [process.execPath, 'loud.mjs'],
  });
  const run = await store.runTool('tool-loud', 1, []);
  assert.equal(run.ok, true);
  assert.equal(run.truncated, true);
  assert.ok(run.stdout.length <= 16 * 1024);
  assert.ok(run.stdout.trimEnd().endsWith('OUTPUT_TAIL'));
  assert.match(run.stderr, /Bearer \[redacted\]/);
  assert.ok(!run.stderr.includes('topsecrettoken'));
  assert.ok(run.artifact !== undefined);
  assert.ok(run.artifact.readPath !== undefined);
  const read = await artifacts.read({
    runId: 'work',
    stepId: 'work-tool-tool-loud-1-run',
    name: 'work-tool-tool-loud-1-run.json',
  });
  assert.equal(read.bytes, run.artifact.bytes);
  assert.match(read.content, /OUTPUT_TAIL/);
  assert.match(read.content, /Bearer \[redacted\]/);
  assert.ok(!read.content.includes('topsecrettoken'));
  assert.equal(tool.entryHash, run.tool.entryHash);
});

test('cancellation before and during run leaves no output or authorized effect', async () => {
  const gate = new RecordingGate();
  const store = makeStore({ authorization: gate });
  const output = join(workspace, 'cancel-output.txt');
  await store.buildTool({
    id: 'tool-cancel',
    version: 1,
    files: {
      'slow.mjs': `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], 'partial');\nwriteFileSync(process.argv[2] + '.ready', 'ready');\nsetTimeout(() => writeFileSync(process.argv[2], 'late'), 400);\n`,
      'test.mjs': 'process.exit(0);\n',
    },
    outputs: ['cancel-output.txt'],
    testArgv: [process.execPath, 'test.mjs'],
    runArgv: [process.execPath, 'slow.mjs'],
  });
  const preGate = new RecordingGate();
  const preStore = makeStore({ authorization: preGate });
  await assert.rejects(
    preStore.runTool('tool-cancel', 1, [output], AbortSignal.abort()),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_CANCELLED,
  );
  assert.equal(preGate.effects.length, 0);
  await assert.rejects(stat(output));

  const midGate = new RecordingGate();
  const midStore = makeStore({ authorization: midGate });
  const controller = new AbortController();
  const pending = midStore.runTool('tool-cancel', 1, [output], controller.signal);
  const ready = `${output}.ready`;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      await readFile(ready, 'utf8');
      break;
    } catch {
      await delay(10);
    }
  }
  controller.abort();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.DEVICE_CANCELLED,
  );
  await assert.rejects(stat(output));
  await rm(ready, { force: true });
});

test('discoverToolchain finds existing node without installing anything', async () => {
  const discovered = await discoverToolchain({
    runProcess: (request) => runProcess({ ...request, allowedExecutables: allowed }),
    env: { PATH: path.dirname(process.execPath) },
  });
  assert.ok(discovered.node !== undefined);
  assert.equal(discovered.node?.realPath, await realpath(process.execPath));
  assert.ok(discovered.node?.version?.startsWith('v'));
});
