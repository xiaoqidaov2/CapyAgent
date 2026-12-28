import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test, { type TestContext } from 'node:test';
import { ConfigAuthority, CREDENTIAL_TRANSACTIONS_FILE } from '../../src/app/config-authority.js';
import {
  type CredentialScope,
  createCredentialVault,
  credentialRefFor,
  credentialScopeForEndpoint,
  credentialScopeHash,
  KeyringCredentialVault,
  type KeyringModule,
  MemoryCredentialVault,
  parseCredentialRef,
} from '../../src/app/credential-vault.js';
import { inventoryDataRoot, migrateData } from '../../src/app/migrate-data.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { SETTINGS_AUDIT_FILE, SETTINGS_FILE } from '../../src/core/store/settings-store.js';

/**
 * 系统凭据库与作用域绑定（T03、RF1/RF4）。
 *
 * 覆盖：规范化协议/主机/端口/路径前缀/endpointId/user、引用作用域隔离、
 * 按 txnId 幂等、Keyring 适配器、系统库不可用时的私有凭据目录。
 */

const SCOPE_A: CredentialScope = credentialScopeForEndpoint({
  userId: 'alice',
  endpointId: 'ep-a',
  baseUrl: 'https://API.Example.com:443/v1/',
});

const supportsPrivateVault = process.platform === 'linux' || process.platform === 'darwin';

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-vault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function missingKeyring(): Promise<KeyringModule> {
  throw new Error('keyring unavailable');
}

function expectStoreError(error: unknown, detail = 'credential_store_unavailable'): boolean {
  assert.ok(error instanceof CapyAgentError);
  assert.equal(error.code, ERROR.ENVIRONMENT_UNSUPPORTED);
  assert.equal(error.detail, detail);
  return true;
}

function expectAuthError(error: unknown, detail?: string): boolean {
  assert.ok(error instanceof CapyAgentError);
  assert.equal(error.code, ERROR.MODEL_AUTH_FAILED);
  if (detail !== undefined) assert.equal(error.detail, detail);
  return true;
}

test('作用域规范化：协议/主机/默认端口/尾斜杠/路径前缀与 endpointId/user', () => {
  assert.equal(SCOPE_A.baseUrl, 'https://api.example.com/v1');
  assert.equal(SCOPE_A.userId, 'alice');
  assert.equal(SCOPE_A.endpointId, 'ep-a');

  const same = credentialScopeForEndpoint({
    userId: 'ALICE',
    endpointId: 'ep-a',
    baseUrl: 'https://api.example.com/v1//models/',
  });
  assert.equal(credentialScopeHash(same), credentialScopeHash(SCOPE_A));

  const differentHost = credentialScopeForEndpoint({
    userId: 'alice',
    endpointId: 'ep-a',
    baseUrl: 'https://api.example.com:8443/v1',
  });
  assert.notEqual(credentialScopeHash(differentHost), credentialScopeHash(SCOPE_A));

  const differentPath = credentialScopeForEndpoint({
    userId: 'alice',
    endpointId: 'ep-a',
    baseUrl: 'https://api.example.com/v2',
  });
  assert.notEqual(credentialScopeHash(differentPath), credentialScopeHash(SCOPE_A));

  const differentEndpoint = credentialScopeForEndpoint({
    userId: 'alice',
    endpointId: 'ep-b',
    baseUrl: 'https://api.example.com/v1',
  });
  assert.notEqual(credentialScopeHash(differentEndpoint), credentialScopeHash(SCOPE_A));

  const differentUser = credentialScopeForEndpoint({
    userId: 'bob',
    endpointId: 'ep-a',
    baseUrl: 'https://api.example.com/v1',
  });
  assert.notEqual(credentialScopeHash(differentUser), credentialScopeHash(SCOPE_A));

  assert.throws(
    () => credentialScopeForEndpoint({ userId: 'a', endpointId: 'e', baseUrl: 'ftp://x.test' }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
  assert.throws(
    () =>
      credentialScopeForEndpoint({
        userId: 'a',
        endpointId: 'e',
        baseUrl: 'https://user:pass@x.test/v1',
      }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
  assert.throws(
    () =>
      credentialScopeForEndpoint({
        userId: 'a',
        endpointId: 'e',
        baseUrl: 'https://x.test/v1?token=1',
      }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});

test('引用绑定作用域：A 端点的引用不能按 B 端点作用域读取', async () => {
  const vault = new MemoryCredentialVault();
  const ref = await vault.put(SCOPE_A, 'sk-key-a', { txnId: 'txn-1' });
  assert.equal(ref, credentialRefFor(SCOPE_A, 'txn-1'));
  assert.deepEqual(parseCredentialRef(ref), {
    scopeTag: credentialScopeHash(SCOPE_A).slice(0, 32),
    txnId: 'txn-1',
  });
  assert.equal(await vault.read(SCOPE_A, ref), 'sk-key-a');

  const scopeB = credentialScopeForEndpoint({
    userId: 'alice',
    endpointId: 'ep-b',
    baseUrl: 'https://b.example.com/v1',
  });
  await assert.rejects(
    () => vault.read(scopeB, ref),
    (error) => expectAuthError(error, 'scope_mismatch'),
  );
  await assert.rejects(
    () => vault.remove(scopeB, ref),
    (error) => expectAuthError(error, 'scope_mismatch'),
  );
  assert.equal(await vault.has(scopeB, ref), false);
  // 错误作用域的读取失败不会删掉真实凭据。
  assert.equal(await vault.read(SCOPE_A, ref), 'sk-key-a');
});

test('vault 按 txnId 幂等：同 ID 同值返回同引用，不同值冲突', async () => {
  const vault = new MemoryCredentialVault();
  const first = await vault.put(SCOPE_A, 'sk-key-a', { txnId: 'txn-idem' });
  const second = await vault.put(SCOPE_A, 'sk-key-a', { txnId: 'txn-idem' });
  assert.equal(second, first);
  await assert.rejects(
    () => vault.put(SCOPE_A, 'sk-key-b', { txnId: 'txn-idem' }),
    (error: unknown) => error instanceof CapyAgentError && error.detail === 'credential_conflict',
  );
  await vault.remove(SCOPE_A, first);
  assert.equal(await vault.has(SCOPE_A, first), false);
  await assert.rejects(
    () => vault.read(SCOPE_A, first),
    (error) => expectAuthError(error, 'credential_missing'),
  );
  // 删除后再次写入同一 txnId 可以重建（幂等重试场景）。
  assert.equal(await vault.put(SCOPE_A, 'sk-key-b', { txnId: 'txn-idem' }), first);
});

test('Keyring 适配器：AsyncEntry 按作用域隔离、幂等写入并删除', async () => {
  const store = new Map<string, string>();
  const calls: string[] = [];
  const module: KeyringModule = {
    AsyncEntry: class {
      private readonly key: string;
      constructor(service: string, username: string) {
        this.key = `${service}\u0000${username}`;
        calls.push(`open:${service}:${username}`);
      }
      async getPassword(): Promise<string | null> {
        return store.get(this.key) ?? null;
      }
      async setPassword(password: string): Promise<void> {
        store.set(this.key, password);
        calls.push(`set:${this.key}`);
      }
      async deletePassword(): Promise<boolean> {
        const had = store.delete(this.key);
        calls.push(`delete:${this.key}`);
        return had;
      }
    },
  };
  const vault = new KeyringCredentialVault(module);
  assert.equal(vault.backend, 'keyring');
  assert.equal(vault.persistent, true);

  const ref = await vault.put(SCOPE_A, 'sk-key-a', { txnId: 'txn-1' });
  assert.equal(await vault.read(SCOPE_A, ref), 'sk-key-a');
  assert.equal(await vault.has(SCOPE_A, ref), true);
  // 幂等重放不会再次 setPassword。
  const setCalls = calls.filter((call) => call.startsWith('set:'));
  assert.equal(setCalls.length, 1);
  assert.equal(await vault.put(SCOPE_A, 'sk-key-a', { txnId: 'txn-1' }), ref);
  assert.equal(calls.filter((call) => call.startsWith('set:')).length, 1);
  await assert.rejects(
    () => vault.put(SCOPE_A, 'sk-other', { txnId: 'txn-1' }),
    (error: unknown) => error instanceof CapyAgentError && error.detail === 'credential_conflict',
  );
  assert.match(calls[0] ?? '', /CapyAgent:capy:v1:/);
  assert.match(calls[0] ?? '', /alice$/);

  const scopeB = credentialScopeForEndpoint({
    userId: 'alice',
    endpointId: 'ep-b',
    baseUrl: 'https://b.example.com/v1',
  });
  const beforeCalls = calls.length;
  await assert.rejects(
    () => vault.read(scopeB, ref),
    (error) => expectAuthError(error, 'scope_mismatch'),
  );
  assert.equal(
    calls.length,
    beforeCalls,
    'scope mismatch must be rejected before touching keyring',
  );

  await vault.remove(SCOPE_A, ref);
  assert.equal(await vault.has(SCOPE_A, ref), false);
});

test('仅系统凭据库不可用时拒绝写入；测试可显式使用会话内存库', async (t) => {
  const dataRoot = await tempRoot(t);
  const unavailable = await createCredentialVault({
    dataRoot,
    backend: 'keyring',
    loadKeyring: missingKeyring,
  });
  assert.equal(unavailable.backend, 'unavailable');
  assert.equal(unavailable.persistent, false);
  await assert.rejects(
    () => unavailable.vault.put(SCOPE_A, 'sk-key-a'),
    (error) => expectStoreError(error),
  );
  if (!supportsPrivateVault) {
    const auto = await createCredentialVault({ dataRoot, loadKeyring: missingKeyring });
    await assert.rejects(
      () => auto.vault.put(SCOPE_A, 'sk-key-a'),
      (error) => expectStoreError(error),
    );
  }

  const explicit = await createCredentialVault({ backend: 'session-memory' });
  assert.equal(explicit.backend, 'session-memory');
  assert.equal(explicit.reason, 'explicit_session_memory');
  assert.equal(explicit.persistent, false);
  const ref = await explicit.vault.put(SCOPE_A, 'sk-session', { txnId: 'txn-session' });
  assert.equal(await explicit.vault.read(SCOPE_A, ref), 'sk-session');
  assert.deepEqual(await readdir(dataRoot), []);
});

test('私有库：独立启动可恢复凭据，作用域不混配且同事务不覆盖', {
  skip: !supportsPrivateVault,
}, async (t) => {
  const dataRoot = await tempRoot(t);
  const options = { dataRoot, loadKeyring: missingKeyring };
  const first = await createCredentialVault(options);
  assert.equal(first.backend, 'private-file');
  assert.equal(first.persistent, true);
  const neighboringRefs = await Promise.all([
    first.vault.put(SCOPE_A, 'sk-case-sensitive-id', { txnId: 'Persisted' }),
    first.vault.put(SCOPE_A, 'sk-temp-like-id', { txnId: 'persisted.tmp' }),
  ]);
  const ref = await first.vault.put(SCOPE_A, 'sk-fallback', { txnId: 'persisted' });
  const { vault } = await createCredentialVault(options);
  assert.equal(await vault.read(SCOPE_A, ref), 'sk-fallback');
  assert.equal(await vault.put(SCOPE_A, 'sk-fallback', { txnId: 'persisted' }), ref);
  await assert.rejects(
    () => vault.put(SCOPE_A, 'sk-conflicting', { txnId: 'persisted' }),
    (error: unknown) => error instanceof CapyAgentError && error.detail === 'credential_conflict',
  );
  for (const wrongScope of [
    { ...SCOPE_A, baseUrl: 'https://other.example.com/v1' },
    { ...SCOPE_A, userId: 'bob' },
  ]) {
    await assert.rejects(
      () => vault.read(wrongScope, ref),
      (error) => expectAuthError(error, 'scope_mismatch'),
    );
    await assert.rejects(
      () => vault.remove(wrongScope, ref),
      (error) => expectAuthError(error, 'scope_mismatch'),
    );
  }
  const other = await createCredentialVault({ ...options, dataRoot: await tempRoot(t) });
  await assert.rejects(
    () => other.vault.read(SCOPE_A, ref),
    (error) => expectAuthError(error, 'credential_missing'),
  );
  await vault.remove(SCOPE_A, ref);
  const restarted = await createCredentialVault(options);
  await assert.rejects(
    () => restarted.vault.read(SCOPE_A, ref),
    (error) => expectAuthError(error, 'credential_missing'),
  );
  assert.deepEqual(
    await Promise.all(neighboringRefs.map((otherRef) => restarted.vault.read(SCOPE_A, otherRef))),
    ['sk-case-sensitive-id', 'sk-temp-like-id'],
  );
});

test('自动私有库：原生条目构造或写入失败后，密钥重启可用', {
  skip: !supportsPrivateVault,
}, async (t) => {
  for (const failure of ['constructor', 'write']) {
    const dataRoot = await tempRoot(t);
    let available = false;
    const options = {
      dataRoot,
      loadKeyring: async (): Promise<KeyringModule> => ({
        AsyncEntry: class {
          constructor() {
            if (failure === 'constructor' && !available) throw new Error('keyring locked');
          }
          async getPassword(): Promise<null> {
            return null;
          }
          async setPassword(password: string): Promise<void> {
            if (!available) throw new Error(`internal error writing ${password}`);
          }
          async deletePassword(): Promise<boolean> {
            return false;
          }
        },
      }),
    };
    const { vault } = await createCredentialVault(options);
    const ref = await vault.put(SCOPE_A, 'sk-fallback-after-native-error', { txnId: 'stored' });
    available = true;
    const restarted = await createCredentialVault(options);
    assert.equal(await restarted.vault.read(SCOPE_A, ref), 'sk-fallback-after-native-error');
  }
});

test('系统库恢复后，离线撤销的旧密钥不会重新出现', { skip: !supportsPrivateVault }, async (t) => {
  const dataRoot = await tempRoot(t);
  const nativeEntries = new Map<string, string>();
  const loadKeyring = async (): Promise<KeyringModule> => ({
    AsyncEntry: class {
      constructor(private readonly service: string) {}
      async getPassword(): Promise<string | null> {
        return nativeEntries.get(this.service) ?? null;
      }
      async setPassword(password: string): Promise<void> {
        nativeEntries.set(this.service, password);
      }
      async deletePassword(): Promise<boolean> {
        return nativeEntries.delete(this.service);
      }
    },
  });
  const { vault } = await createCredentialVault({ dataRoot, loadKeyring });
  const ref = await vault.put(SCOPE_A, 'sk-native', { txnId: 'native' });
  const nativeOnly = await createCredentialVault({ dataRoot, backend: 'keyring', loadKeyring });
  assert.equal(await nativeOnly.vault.read(SCOPE_A, ref), 'sk-native');
  const offline = await createCredentialVault({ dataRoot, loadKeyring: missingKeyring });
  // Losing access to native storage must not turn an existing transaction into a new one.
  await assert.rejects(
    () => offline.vault.put(SCOPE_A, 'sk-not-the-native-key', { txnId: 'native' }),
    (error) => expectStoreError(error),
  );
  assert.equal(await vault.read(SCOPE_A, ref), 'sk-native');
  await offline.vault.remove(SCOPE_A, ref);
  const restarted = await createCredentialVault({ dataRoot, loadKeyring });
  await assert.rejects(
    () => restarted.vault.read(SCOPE_A, ref),
    (error) => expectAuthError(error, 'credential_missing'),
  );
});

test('私有库拒绝宽松权限、符号链接文件或重定向的数据根', {
  skip: !supportsPrivateVault,
}, async (t) => {
  const base = await tempRoot(t);
  const dataRoot = path.join(base, 'root');
  const { vault } = await createCredentialVault({ dataRoot, loadKeyring: missingKeyring });
  const ref = await vault.put(SCOPE_A, 'sk-private', { txnId: 'private' });
  const secretsDir = path.join(dataRoot, '.secrets');
  const [vaultDirName] = await readdir(secretsDir);
  assert.ok(vaultDirName);
  const vaultDir = path.join(secretsDir, vaultDirName);
  const [fileName] = await readdir(vaultDir);
  assert.ok(fileName);
  const credentialFile = path.join(vaultDir, fileName);
  assert.equal((await stat(vaultDir)).mode & 0o777, 0o700);
  assert.equal((await stat(credentialFile)).mode & 0o777, 0o600);
  await chmod(credentialFile, 0o644);
  await assert.rejects(
    () => vault.read(SCOPE_A, ref),
    (error) => expectStoreError(error, 'credential_store_unsafe'),
  );
  await chmod(credentialFile, 0o600);
  await chmod(vaultDir, 0o755);
  await assert.rejects(
    () => vault.read(SCOPE_A, ref),
    (error) => expectStoreError(error, 'credential_store_unsafe'),
  );
  await chmod(vaultDir, 0o700);

  const redirect = path.join(base, 'root-link');
  await symlink(dataRoot, redirect);
  const redirected = await createCredentialVault({
    dataRoot: redirect,
    loadKeyring: missingKeyring,
  });
  await assert.rejects(
    () => redirected.vault.read(SCOPE_A, ref),
    (error) => expectStoreError(error, 'credential_store_unsafe'),
  );

  const outside = path.join(base, 'outside');
  await writeFile(outside, 'test sentinel', { mode: 0o600 });
  await rm(credentialFile);
  await symlink(outside, credentialFile);
  await assert.rejects(
    () => vault.read(SCOPE_A, ref),
    (error) => expectStoreError(error, 'credential_store_unsafe'),
  );
  await assert.rejects(
    () => vault.remove(SCOPE_A, ref),
    (error) => expectStoreError(error, 'credential_store_unsafe'),
  );
  assert.equal(await readFile(outside, 'utf8'), 'test sentinel');
});

test('迁移导入的凭据重启可用，不进入清单、备份或配置元数据', {
  skip: !supportsPrivateVault,
}, async (t) => {
  const base = await tempRoot(t);
  const oldRoot = path.join(base, 'old');
  const dataRoot = path.join(base, 'new');
  const secret = 'sk-test-legacy-migration';
  await mkdir(path.join(oldRoot, '.secrets'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(oldRoot, '.secrets', 'model-key'), secret, { mode: 0o600 });
  await writeFile(
    path.join(oldRoot, SETTINGS_FILE),
    JSON.stringify({
      schemaVersion: 1,
      language: 'zh-CN',
      defaultBudget: { maxSteps: 12, maxDurationMs: 60_000, maxTokens: 8192 },
      updatedAt: '2026-01-02T03:04:05.000Z',
    }),
  );
  await writeFile(
    path.join(oldRoot, 'model-config.json'),
    JSON.stringify({
      baseUrl: 'https://upgrade.example.test/prefix/v1/models',
      endpointId: 'old-internal-id',
      modelId: 'fixture-model',
    }),
  );
  const { vault } = await createCredentialVault({ dataRoot, loadKeyring: missingKeyring });
  const report = await migrateData(oldRoot, dataRoot, {
    legacySecret: { mode: 'confirm', vault, confirm: () => 'import' },
  });
  assert.equal(report.state, 'committed');
  assert.equal(report.legacySecret.deleted, true);
  await assert.rejects(() => stat(path.join(oldRoot, '.secrets', 'model-key')), { code: 'ENOENT' });

  const restarted = await createCredentialVault({ dataRoot, loadKeyring: missingKeyring });
  const authority = new ConfigAuthority(dataRoot, { vault: restarted.vault });
  const view = await authority.read();
  assert.deepEqual(view.endpoint, {
    id: 'old-internal-id',
    baseUrl: 'https://upgrade.example.test/prefix/v1',
  });
  assert.equal(await (await authority.snapshot(view.rev)).resolveApiKey(), secret);
  const inventory = await inventoryDataRoot(dataRoot);
  assert.equal(
    inventory.files.some((entry) => entry.path.startsWith('.secrets/')),
    false,
  );
  const backupPath = report.backup.path;
  assert.ok(backupPath);
  await assert.rejects(() => stat(path.join(dataRoot, backupPath, '.secrets')), { code: 'ENOENT' });
  for (const file of [
    SETTINGS_FILE,
    SETTINGS_AUDIT_FILE,
    CREDENTIAL_TRANSACTIONS_FILE,
    'migration-v2.json',
  ]) {
    const text = await readFile(path.join(dataRoot, file), 'utf8');
    assert.equal(text.includes(secret), false);
    assert.equal(text.includes('defaultBudget'), false);
  }
});

test('私有库：主组可写的祖先与数据根不误拒，其他人可写仍拒绝并指明路径与修法', {
  skip: !supportsPrivateVault || process.getegid === undefined,
}, async (t) => {
  const base = await tempRoot(t);
  const dataRoot = path.join(base, 'data');
  await mkdir(dataRoot, { mode: 0o770 });
  await chmod(base, 0o770);
  await chmod(dataRoot, 0o770);
  const { vault } = await createCredentialVault({ dataRoot, loadKeyring: missingKeyring });
  const ref = await vault.put(SCOPE_A, 'sk-group-writable', { txnId: 'group-writable' });
  assert.equal(await vault.read(SCOPE_A, ref), 'sk-group-writable');

  await chmod(base, 0o777);
  await assert.rejects(
    () => vault.read(SCOPE_A, ref),
    (error: unknown) => {
      assert.ok(expectStoreError(error, 'credential_store_unsafe'));
      assert.ok(error instanceof CapyAgentError);
      assert.match(error.message, new RegExp(base.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
      assert.match(error.message, /chmod|移出|系统凭据库/u);
      return true;
    },
  );
  await chmod(base, 0o770);
  assert.equal(await vault.read(SCOPE_A, ref), 'sk-group-writable');
});
