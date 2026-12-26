import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { z } from 'zod';
import { type CliIO, runCli } from '../../src/cli/index.js';
import { ERROR } from '../../src/contracts/errors.js';
import { CandidateStore } from '../../src/core/store/candidate-store.js';

type Captured = { io: CliIO; out: string[]; err: string[] };

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line) => out.push(line), err: (line) => err.push(line) } };
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-cli-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

const TRACE = path.resolve('test/fixtures/golden/v1/trace.json');
const NOW = () => new Date('2026-12-09T08:00:00.000Z');

function lastJson(output: string[]): unknown {
  return JSON.parse(output.join('\n'));
}

const compileOutput = z.object({ contentHash: z.string(), candidateId: z.string() });
const listOutput = z.array(z.object({ id: z.string() }));
const publishedOutput = z.object({ version: z.string(), previousVersion: z.string().optional() });
const importedOutput = z.object({ ok: z.boolean(), skillId: z.string(), contentHash: z.string() });

async function compileAsset(
  root: string,
  version = '0.1.0',
): Promise<{ contentHash: string; candidateId: string }> {
  const captured = capture();
  const code = await runCli(
    [
      '--root',
      root,
      'compile',
      '--trace',
      TRACE,
      '--out',
      'wf.cli',
      '--version',
      version,
      '--progress-fields',
      'quest.stage,screen',
    ],
    { io: captured.io, now: NOW },
  );
  assert.equal(code, 0, captured.err.join('\n'));
  return compileOutput.parse(lastJson(captured.out));
}

async function approveAsset(root: string, candidateId: string): Promise<void> {
  const captured = capture();
  const code = await runCli(['--root', root, 'review', candidateId, '--approve'], {
    io: captured.io,
    now: NOW,
  });
  assert.equal(code, 0, captured.err.join('\n'));
  // 手填数字已移除；发布前验证由执行器写入逐次证据，CLI 测试用同一审查库
  // （与 GUI 共用数据根）模拟执行器落库。
  const at = NOW().toISOString();
  const store = new CandidateStore(root, { clock: { now: () => NOW().getTime() } });
  await store.recordValidation(
    candidateId,
    {
      runs: 3,
      passRate: 1,
      performedAt: at,
      status: 'passed',
      attempts: Array.from({ length: 3 }, (_, index) => ({
        attempt: index + 1,
        runId: `val-${index + 1}`,
        startedAt: at,
        finishedAt: at,
        outcome: 'passed',
        terminal: 'Done',
        modelCalls: 0,
        steps: 1,
        tracePath: `traces/val-${index + 1}/trace.jsonl`,
      })),
    },
    { actor: 'test:executor', at },
  );
}

test('compile saves a workflow asset and repeated compilation is idempotent', async (t) => {
  const root = await tempRoot(t);
  const first = await compileAsset(root);

  const second = capture();
  const code = await runCli(
    [
      '--root',
      root,
      'compile',
      '--trace',
      TRACE,
      '--out',
      'wf.cli',
      '--progress-fields',
      'quest.stage,screen',
    ],
    { io: second.io, now: () => new Date('2026-12-10T09:00:00.000Z') },
  );
  assert.equal(code, 0, second.err.join('\n'));
  assert.equal(compileOutput.parse(lastJson(second.out)).contentHash, first.contentHash);
});

test('compile fails on a missing trace file and on a missing flag', async (t) => {
  const root = await tempRoot(t);
  const missingFile = capture();
  assert.equal(
    await runCli(
      ['--root', root, 'compile', '--trace', path.join(root, 'nope.json'), '--out', 'wf.cli'],
      { io: missingFile.io, now: NOW },
    ),
    1,
  );
  assert.match(missingFile.err.join('\n'), new RegExp(ERROR.CONTRACT_VALIDATION_FAILED));

  const missingFlag = capture();
  assert.equal(
    await runCli(['--root', root, 'compile', '--out', 'wf.cli'], {
      io: missingFlag.io,
      now: NOW,
    }),
    1,
  );
  assert.match(missingFlag.err.join('\n'), /--trace/);
});

test('list prints saved assets and rejects an unknown kind', async (t) => {
  const root = await tempRoot(t);
  await compileAsset(root);

  const listed = capture();
  assert.equal(await runCli(['--root', root, 'list'], { io: listed.io, now: NOW }), 0);
  const assets = listOutput.parse(lastJson(listed.out));
  assert.deepEqual(
    assets.map((asset) => asset.id),
    ['wf.cli'],
  );

  const badKind = capture();
  assert.equal(
    await runCli(['--root', root, 'list', '--kind', 'nonsense'], { io: badKind.io, now: NOW }),
    1,
  );
  assert.match(badKind.err.join('\n'), /--kind/);
});

test('review refuses hand-filled validation numbers', async (t) => {
  const root = await tempRoot(t);
  const compiled = await compileAsset(root);
  const captured = capture();
  const code = await runCli(
    [
      '--root',
      root,
      'review',
      compiled.candidateId,
      '--approve',
      '--runs',
      '3',
      '--pass-rate',
      '1',
    ],
    { io: captured.io, now: NOW },
  );
  assert.equal(code, 1);
  assert.match(captured.err.join('\n'), /只能由发布前的复跑执行器写入/);
});

test('publish switches the current version and refuses an unknown version', async (t) => {
  const root = await tempRoot(t);
  const compiled = await compileAsset(root);
  await approveAsset(root, compiled.candidateId);

  const published = capture();
  assert.equal(
    await runCli(['--root', root, 'publish', 'wf.cli', '0.1.0'], { io: published.io, now: NOW }),
    0,
  );
  const ref = publishedOutput.parse(lastJson(published.out));
  assert.equal(ref.version, '0.1.0');

  const missing = capture();
  assert.equal(
    await runCli(['--root', root, 'publish', 'wf.cli', '9.9.9'], { io: missing.io, now: NOW }),
    1,
  );
  assert.match(missing.err.join('\n'), new RegExp(ERROR.STORE_VERSION_NOT_FOUND));
});

test('review refuses hand-filled run counts and publish stays blocked without evidence', async (t) => {
  const root = await tempRoot(t);
  const compiled = await compileAsset(root);

  const handFilled = capture();
  assert.equal(
    await runCli(
      [
        '--root',
        root,
        'review',
        compiled.candidateId,
        '--approve',
        '--runs',
        '3',
        '--pass-rate',
        '1',
      ],
      { io: handFilled.io, now: NOW },
    ),
    1,
  );
  assert.match(handFilled.err.join('\n'), /--runs\/--pass-rate 已移除/);

  const approved = capture();
  assert.equal(
    await runCli(['--root', root, 'review', compiled.candidateId, '--approve'], {
      io: approved.io,
      now: NOW,
    }),
    0,
  );

  const blocked = capture();
  assert.equal(
    await runCli(['--root', root, 'publish', 'wf.cli', '0.1.0'], { io: blocked.io, now: NOW }),
    1,
  );
  assert.match(blocked.err.join('\n'), /validation_missing/);
});

test('rollback returns to the previous version and refuses an unknown version', async (t) => {
  const root = await tempRoot(t);
  const first = await compileAsset(root, '0.1.0');
  await approveAsset(root, first.candidateId);
  await runCli(['--root', root, 'publish', 'wf.cli', '0.1.0'], { io: capture().io, now: NOW });
  const next = await compileAsset(root, '0.1.1');
  await approveAsset(root, next.candidateId);
  const second = capture();
  assert.equal(
    await runCli(['--root', root, 'publish', 'wf.cli', '0.1.1'], { io: second.io, now: NOW }),
    0,
  );
  assert.equal(publishedOutput.parse(lastJson(second.out)).previousVersion, '0.1.0');

  const rolled = capture();
  assert.equal(
    await runCli(['--root', root, 'rollback', 'wf.cli', '0.1.0'], { io: rolled.io, now: NOW }),
    0,
  );
  assert.equal(publishedOutput.parse(lastJson(rolled.out)).previousVersion, '0.1.1');

  const missing = capture();
  assert.equal(
    await runCli(['--root', root, 'rollback', 'wf.cli', '9.9.9'], { io: missing.io, now: NOW }),
    1,
  );
  assert.match(missing.err.join('\n'), new RegExp(ERROR.STORE_VERSION_NOT_FOUND));
});

test('export writes a zip and refuses an unknown asset', async (t) => {
  const root = await tempRoot(t);
  const compiled = await compileAsset(root);
  await approveAsset(root, compiled.candidateId);
  await runCli(['--root', root, 'publish', 'wf.cli', '0.1.0'], { io: capture().io, now: NOW });

  const out = path.join(root, 'wf.cli.zip');
  const exported = capture();
  assert.equal(
    await runCli(['--root', root, 'export', 'wf.cli', '0.1.0', '--out', out], {
      io: exported.io,
      now: NOW,
    }),
    0,
  );
  const bytes = await readFile(out);
  assert.equal(bytes.subarray(0, 2).toString('utf8'), 'PK');
  assert.ok((await stat(out)).size > 0);

  const missing = capture();
  assert.equal(
    await runCli(['--root', root, 'export', 'wf.missing', '0.1.0', '--out', out], {
      io: missing.io,
      now: NOW,
    }),
    1,
  );
  assert.match(missing.err.join('\n'), new RegExp(ERROR.STORE_VERSION_NOT_FOUND));
});

test('import restores an exported package and rejects a non-package file', async (t) => {
  const sourceRoot = await tempRoot(t);
  const targetRoot = await tempRoot(t);
  const compiled = await compileAsset(sourceRoot);
  await approveAsset(sourceRoot, compiled.candidateId);
  await runCli(['--root', sourceRoot, 'publish', 'wf.cli', '0.1.0'], {
    io: capture().io,
    now: NOW,
  });
  const zip = path.join(sourceRoot, 'wf.cli.zip');
  await runCli(['--root', sourceRoot, 'export', 'wf.cli', '0.1.0', '--out', zip], {
    io: capture().io,
    now: NOW,
  });

  const imported = capture();
  assert.equal(
    await runCli(['--root', targetRoot, 'import', zip], { io: imported.io, now: NOW }),
    0,
  );
  const result = importedOutput.parse(lastJson(imported.out));
  assert.equal(result.ok, true);
  assert.equal(result.skillId, 'wf.cli');
  assert.equal(typeof result.contentHash, 'string');

  const listed = capture();
  assert.equal(await runCli(['--root', targetRoot, 'list'], { io: listed.io, now: NOW }), 0);
  assert.deepEqual(
    listOutput.parse(lastJson(listed.out)).map((asset) => asset.id),
    ['wf.cli'],
  );

  const badFile = path.join(targetRoot, 'not-a-package.txt');
  await writeFile(badFile, 'hello');
  const rejected = capture();
  assert.equal(
    await runCli(['--root', targetRoot, 'import', badFile], { io: rejected.io, now: NOW }),
    1,
  );
  assert.match(rejected.err.join('\n'), new RegExp(ERROR.SKILL_PACKAGE_INVALID));
});

test('run forwards every user flag to run.main and maps --root', async (t) => {
  const root = await tempRoot(t);
  let received: readonly string[] | undefined;
  const assertion = JSON.stringify({
    kind: 'ocr',
    mode: 'contains',
    text: 'Settings',
    region: { x: 0, y: 0, width: 1, height: 1 },
  });
  const ok = capture();
  assert.equal(
    await runCli(
      [
        '--root',
        root,
        'run',
        '--executable',
        'C:\\game.exe',
        '--game-profile',
        'docs/g0-evidence/game-profile.json',
        '--goal',
        '领委托',
        '--goal-assertion',
        assertion,
        '--recognizer',
        'maa',
        '--dry-run',
        '--exe-arg',
        '--rendering-driver',
        '--mode',
        'explore',
      ],
      {
        io: ok.io,
        now: NOW,
        run: async (args) => {
          received = args.argv;
          return 0;
        },
      },
    ),
    0,
  );

  // 全局 `--root` 只以数据根映射出现；其余参数连同顺序、重复项原样送达。
  assert.deepEqual(received, [
    '--data-root',
    root,
    '--allow-root',
    root,
    '--executable',
    'C:\\game.exe',
    '--game-profile',
    'docs/g0-evidence/game-profile.json',
    '--goal',
    '领委托',
    '--goal-assertion',
    assertion,
    '--recognizer',
    'maa',
    '--dry-run',
    '--exe-arg',
    '--rendering-driver',
    '--mode',
    'explore',
  ]);
});

test('run leaves explicit data-root flags alone and keeps unknown flags', async () => {
  let received: readonly string[] | undefined;
  const ok = capture();
  assert.equal(
    await runCli(
      [
        'run',
        '--data-root',
        'D:\\runs',
        '--allow-root',
        'D:\\runs',
        '--executable',
        'C:\\game.exe',
        '--goal',
        '领委托',
        '--unknown-flag',
        'kept',
      ],
      {
        io: ok.io,
        run: async (args) => {
          received = args.argv;
          return 0;
        },
      },
    ),
    0,
  );
  assert.deepEqual(received, [
    '--data-root',
    'D:\\runs',
    '--allow-root',
    'D:\\runs',
    '--executable',
    'C:\\game.exe',
    '--goal',
    '领委托',
    '--unknown-flag',
    'kept',
  ]);
});

test('run --help delegates to run.ts so the flag list has one owner', async () => {
  let received: readonly string[] | undefined;
  const help = capture();
  assert.equal(
    await runCli(['run', '--help'], {
      io: help.io,
      run: async (args) => {
        received = args.argv;
        return 0;
      },
    }),
    0,
  );
  assert.deepEqual(received, ['--help']);
});

test('run fails with exit 2 when the real implementation gets no game profile', async (t) => {
  const root = await tempRoot(t);

  // `run` 的真实实现（src/cli/run.ts，Issue #25）要求 `--game-profile` 与至少
  // 一条 `--goal-assertion`。缺参按用法错误返回 2（1 是运行失败，2 是调用方式
  // 不对），且不启动、不绑定。这里验证 index 的转发没有替 run.ts 吞掉校验。
  const unwired = capture();
  assert.equal(
    await runCli(['--root', root, 'run', '--executable', 'C:\\game.exe', '--goal', '领委托'], {
      io: unwired.io,
      now: NOW,
    }),
    2,
  );
  // `run` 的实现直接写 console（它本来是一个独立可执行入口），所以这里不断言
  // 具体文案，只断言「拒绝了，且没有假装跑过」。文案断言属于 run.ts 自己的测试。
});

test('help exits 0 and an unknown command exits 1', async () => {
  const help = capture();
  assert.equal(await runCli(['--help'], { io: help.io }), 0);
  assert.match(help.out.join('\n'), /capyagent run/);

  const unknown = capture();
  assert.equal(await runCli(['nope'], { io: unknown.io }), 1);
  assert.match(unknown.err.join('\n'), /未知命令/);
});
