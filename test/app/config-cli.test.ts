import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { MemoryCredentialVault } from '../../src/app/credential-vault.js';
import { type CliIO, runCli } from '../../src/cli/index.js';
import { SETTINGS_AUDIT_FILE, SETTINGS_FILE } from '../../src/core/store/settings-store.js';

/**
 * `capyagent settings get|set` 走 ConfigAuthority 单一入口（T03）。
 * 密钥只从 `--api-key-env` 指向的环境变量读取，绝不经 argv 或输出回显。
 */

type Captured = { io: CliIO; out: string[]; err: string[] };

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line) => out.push(line), err: (line) => err.push(line) } };
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-config-cli-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function lastJson<T>(output: string[]): T {
  return JSON.parse(output.join('\n')) as T;
}

function cliDeps(captured: Captured, vault: MemoryCredentialVault) {
  return {
    io: captured.io,
    now: () => new Date(1_767_000_000_000),
    vault,
  };
}

test('settings set 写 v2 配置与 vault 引用，get 读回；密钥不进 argv/文件/输出', async (t) => {
  const root = await tempRoot(t);
  const vault = new MemoryCredentialVault();
  let previous: string | undefined;
  const keyVar = 'CAPYAGENT_TEST_CLI_KEY';
  previous = process.env[keyVar];
  process.env[keyVar] = 'sk-CLI-SECRET-MUST-NOT-LEAK';
  t.after(() => {
    if (previous === undefined) delete process.env[keyVar];
    else process.env[keyVar] = previous;
  });
  try {
    const set = capture();
    const code = await runCli(
      [
        '--root',
        root,
        'settings',
        'set',
        '--base-url',
        'https://A.Example.com:443/v1/',
        '--model-id',
        'vision-b',
        '--selection',
        'pinned',
        '--permission-mode',
        'rules',
        '--api-key-env',
        keyVar,
      ],
      cliDeps(set, vault),
    );
    assert.equal(code, 0, set.err.join('\n'));
    const written = lastJson<Record<string, unknown>>(set.out);
    assert.equal(written.rev, 1);
    assert.equal(written.hasKey, true);
    assert.equal(written.credentialSource, 'vault');
    assert.deepEqual(written.endpoint, { baseUrl: 'https://a.example.com/v1' });
    assert.equal(written.modelId, 'vision-b');
    assert.equal(written.selection, 'pinned');
    assert.equal(written.permissionMode, 'rules');
    assert.equal('defaultBudget' in written, false);
    assert.equal(JSON.stringify(set.out).includes('sk-CLI-SECRET-MUST-NOT-LEAK'), false);
    assert.equal(JSON.stringify(written).includes('credentialRef'), false);

    const got = capture();
    assert.equal(
      await runCli(['--root', root, 'settings', 'get'], cliDeps(got, vault)),
      0,
      got.err.join('\n'),
    );
    assert.deepEqual(lastJson<Record<string, unknown>>(got.out), written);

    const stored = await readFile(path.join(root, SETTINGS_FILE), 'utf8');
    assert.equal(JSON.parse(stored).schemaVersion, 2);
    assert.equal(stored.includes('sk-CLI-SECRET-MUST-NOT-LEAK'), false);
    const audit = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');
    assert.equal(audit.includes('sk-CLI-SECRET-MUST-NOT-LEAK'), false);
    assert.match(audit, /"who":"cli"/);
  } finally {
    if (previous === undefined) delete process.env[keyVar];
    else process.env[keyVar] = previous;
  }
});

test('settings set --expected-rev 拒绝旧版本且不改配置；--clear-key 撤销凭据', async (t) => {
  const root = await tempRoot(t);
  const vault = new MemoryCredentialVault();
  const keyVar = 'CAPYAGENT_TEST_CLI_KEY2';
  const previous = process.env[keyVar];
  process.env[keyVar] = 'sk-CLI-KEY-2';
  t.after(() => {
    if (previous === undefined) delete process.env[keyVar];
    else process.env[keyVar] = previous;
  });
  try {
    assert.equal(
      await runCli(
        [
          '--root',
          root,
          'settings',
          'set',
          '--base-url',
          'https://a.example.com/v1',
          '--api-key-env',
          keyVar,
        ],
        cliDeps(capture(), vault),
      ),
      0,
    );
    const before = await readFile(path.join(root, SETTINGS_FILE), 'utf8');

    const stale = capture();
    const staleCode = await runCli(
      ['--root', root, 'settings', 'set', '--expected-rev', '0', '--model-id', 'stale'],
      cliDeps(stale, vault),
    );
    assert.equal(staleCode, 1);
    assert.match(stale.err.join('\n'), /STORE_VERSION_NOT_FOUND\/stale_rev/);
    assert.equal(await readFile(path.join(root, SETTINGS_FILE), 'utf8'), before);

    const cleared = capture();
    const clearCode = await runCli(
      ['--root', root, 'settings', 'set', '--expected-rev', '1', '--clear-key'],
      cliDeps(cleared, vault),
    );
    assert.equal(clearCode, 0, cleared.err.join('\n'));
    const view = lastJson<Record<string, unknown>>(cleared.out);
    assert.equal(view.rev, 2);
    assert.equal(view.hasKey, false);
    assert.equal(view.credentialSource, 'none');
  } finally {
    if (previous === undefined) delete process.env[keyVar];
    else process.env[keyVar] = previous;
  }
});

test('settings set 缺少 api-key-env 指向的值或空更新时退出 1 且不落盘', async (t) => {
  const root = await tempRoot(t);
  const vault = new MemoryCredentialVault();
  const empty = capture();
  assert.equal(await runCli(['--root', root, 'settings', 'set'], cliDeps(empty, vault)), 1);
  const missing = capture();
  assert.equal(
    await runCli(
      ['--root', root, 'settings', 'set', '--api-key-env', 'CAPYAGENT_TEST_MISSING_ENV'],
      cliDeps(missing, vault),
    ),
    1,
  );
  await assert.rejects(() => readFile(path.join(root, SETTINGS_FILE), 'utf8'), {
    code: 'ENOENT',
  });
});
