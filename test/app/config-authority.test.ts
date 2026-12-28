import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import {
  ConfigAuthority,
  type ConfigStageHookName,
  CREDENTIAL_TRANSACTIONS_FILE,
} from '../../src/app/config-authority.js';
import {
  credentialRefFor,
  credentialScopeForEndpoint,
  KeyringCredentialVault,
  MemoryCredentialVault,
} from '../../src/app/credential-vault.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  readStoredSettingsFile,
  SETTINGS_AUDIT_FILE,
  SETTINGS_FILE,
} from '../../src/core/store/settings-store.js';
import { createModelRuntime } from '../../src/model/runtime.js';

/**
 * 单一配置源与凭据事务（T03、RF1、RF4）。
 *
 * 覆盖：
 *  - credentialCommitCrash：vault 写后 / 替换配置前后 / 审计前后崩溃，恢复后仅一组可用配对；
 *  - changedOrigin：A→B 改地址后旧 Key 发送次数为 0；
 *  - 旧 rev 被拒且输入保留；
 *  - 撤销凭据立即中止旧快照后续请求；
 *  - 按版本淘汰资源 Promise（含 rejected）。
 */

const NOW = 1_767_000_000_000;
const clock = { now: () => NOW };

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-authority-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function sequenceIds(prefix = 'txn'): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}-${next}`;
  };
}

function closeServer(server: Server): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  return promise;
}

async function startEndpoint(models: string[]): Promise<{
  server: Server;
  baseUrl: string;
  authorizations: (string | undefined)[];
  paths: string[];
  close: () => Promise<void>;
}> {
  const authorizations: (string | undefined)[] = [];
  const paths: string[] = [];
  const server = createServer((req, res) => {
    authorizations.push(req.headers.authorization);
    paths.push(req.url ?? '');
    if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model' })) }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const { promise, resolve } = Promise.withResolvers<{
    server: Server;
    baseUrl: string;
    authorizations: (string | undefined)[];
    paths: string[];
    close: () => Promise<void>;
  }>();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({
      server,
      baseUrl: `http://127.0.0.1:${port}`,
      authorizations,
      paths,
      close: () => closeServer(server),
    });
  });
  const started = await promise;
  return started;
}

function runtimeForSnapshot(snapshot: {
  endpoint: { id: string; baseUrl: string };
  modelId: string;
  selection: 'auto' | 'pinned';
  limits: { contextWindowTokens: number | null; maxOutputTokens: number | null };
  resolveApiKey(): Promise<string>;
}) {
  return async () => {
    const apiKey = await snapshot.resolveApiKey();
    return createModelRuntime({
      baseUrl: snapshot.endpoint.baseUrl,
      endpointId: snapshot.endpoint.id,
      modelId: snapshot.selection === 'auto' ? 'auto' : snapshot.modelId,
      apiKey,
      ...(snapshot.limits.contextWindowTokens === null
        ? {}
        : { contextWindowTokens: snapshot.limits.contextWindowTokens }),
      ...(snapshot.limits.maxOutputTokens === null
        ? {}
        : { maxOutputTokens: snapshot.limits.maxOutputTokens }),
    });
  };
}

test('credentialCommitCrash（RF4）：各阶段中断后 usablePairs 恒为 1，不混配', async (t) => {
  const stages: ConfigStageHookName[] = [
    'vault_written',
    'config_staged',
    'config_replaced',
    'audit_written',
  ];
  const oldSecret = 'sk-OLD-KEY-MUST-NOT-LEAK';
  const newSecret = 'sk-NEW-KEY-MUST-NOT-LEAK';
  for (const crashStage of stages) {
    const root = await tempRoot(t);
    const vault = new MemoryCredentialVault();
    const endpointA = { baseUrl: 'https://a.example.com/v1' };
    const endpointB = { baseUrl: 'https://b.example.com/v1' };
    const ids = sequenceIds(`crash-${crashStage}`);
    const healthy = new ConfigAuthority(root, {
      clock,
      actor: 'gui',
      vault,
      idFactory: ids,
    });
    const first = await healthy.save(0, { endpoint: endpointA, apiKey: oldSecret });
    assert.equal(first.rev, 1);
    const parsedOld = await readStoredSettingsFile(root);
    assert.ok(parsedOld !== null);
    const oldRef = parsedOld.doc.endpoint.credentialRef;
    assert.ok(oldRef !== undefined);

    const crashing = new ConfigAuthority(root, {
      clock,
      actor: 'gui',
      vault,
      idFactory: ids,
      onStage: (stage) => {
        if (stage === crashStage) throw new Error(`simulated crash at ${stage}`);
      },
    });
    await assert.rejects(
      () => crashing.save(1, { endpoint: endpointB, apiKey: newSecret }),
      /simulated crash/,
    );

    // 新引用由确定性规则可算得；崩溃前它可能已写入 vault，但恢复后必须只剩一组配对。
    const userId = userInfo().username.toLowerCase();
    const newScope = credentialScopeForEndpoint({
      userId,
      endpointId: first.endpoint.id,
      baseUrl: endpointB.baseUrl,
    });
    const oldScope = credentialScopeForEndpoint({
      userId,
      endpointId: first.endpoint.id,
      baseUrl: endpointA.baseUrl,
    });
    const journal = JSON.parse(
      await readFile(path.join(root, CREDENTIAL_TRANSACTIONS_FILE), 'utf8'),
    ) as {
      schemaVersion: number;
      transactions: {
        txnId: string;
        stage: string;
        status: string;
        newCredentialRef?: string;
        createdCredentialRef?: string;
      }[];
    };
    const activeEntry = journal.transactions.find(
      (entry) => entry.txnId === 'crash-' + crashStage + '-2',
    );
    assert.ok(activeEntry !== undefined);
    assert.equal(activeEntry.status, 'pending');
    const newRef = activeEntry.createdCredentialRef;
    assert.ok(newRef !== undefined);
    assert.equal(newRef, credentialRefFor(newScope, activeEntry.txnId));

    // 重启后的第一个操作触发恢复。
    const recovered = new ConfigAuthority(root, {
      clock,
      actor: 'gui',
      vault,
      idFactory: sequenceIds('recover'),
    });
    const recoveredView = await recovered.read();
    const parsedNow = await readStoredSettingsFile(root);
    assert.ok(parsedNow !== null);
    const doc = parsedNow.doc;
    assert.equal(doc.endpoint.credentialRef !== undefined, recoveredView.hasKey);

    const pairs = [
      { ref: oldRef, scope: oldScope, secret: oldSecret, endpoint: endpointA, rev: 1 },
      { ref: newRef, scope: newScope, secret: newSecret, endpoint: endpointB, rev: 2 },
    ];
    let usablePairs = 0;
    for (const pair of pairs) {
      let secret: string | undefined;
      try {
        secret = await vault.read(pair.scope, pair.ref);
      } catch {
        secret = undefined;
      }
      const usable = secret === pair.secret;
      if (usable) {
        // 可用引用必须对应当前配置指针指向的端点。
        assert.equal(doc.endpoint.id, first.endpoint.id);
        assert.equal(doc.endpoint.baseUrl, pair.endpoint.baseUrl);
        assert.equal(doc.rev, pair.rev);
        assert.equal(doc.endpoint.credentialRef, pair.ref);
        usablePairs += 1;
      }
      // 混配检查：旧引用不能被新端点作用域读取，新引用不能被旧端点作用域读取。
      const crossScope = pair.endpoint.baseUrl === endpointA.baseUrl ? newScope : oldScope;
      await assert.rejects(() => vault.read(crossScope, pair.ref));
    }
    assert.equal(usablePairs, 1, `stage ${crashStage} must leave exactly one usable pair`);

    // 非当前引用必须已被回收。
    const surviving = doc.endpoint.credentialRef === oldRef ? newRef : oldRef;
    const survivingScope = surviving === oldRef ? oldScope : newScope;
    assert.equal(await vault.has(survivingScope, surviving), false);

    if (crashStage === 'vault_written' || crashStage === 'config_staged') {
      assert.equal(doc.rev, 1, `crash at ${crashStage} should keep old config`);
      assert.equal(recoveredView.rev, 1);
    } else {
      assert.equal(doc.rev, 2, `crash at ${crashStage} should commit new config`);
      assert.equal(recoveredView.rev, 2);
    }

    // 审计按事务 ID 幂等：已提交的事务恰好一条，恢复不重复补写。
    const auditLines = (await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const committedThisRound = crashStage === 'config_replaced' || crashStage === 'audit_written';
    assert.equal(auditLines.length, committedThisRound ? 2 : 1);
    assert.equal(new Set(auditLines.map((line) => line.txnId)).size, auditLines.length);

    // 事务日志只保留脱敏状态：无密钥明文，且所有事务已终结。
    const journalText = await readFile(path.join(root, CREDENTIAL_TRANSACTIONS_FILE), 'utf8');
    assert.equal(journalText.includes(oldSecret), false);
    assert.equal(journalText.includes(newSecret), false);
    const finalJournal = JSON.parse(journalText) as {
      transactions: { status: string; stage: string }[];
    };
    assert.equal(
      finalJournal.transactions.some((entry) => entry.status === 'pending'),
      false,
    );
    for (const entry of finalJournal.transactions) {
      assert.ok(['committed', 'aborted'].includes(entry.status));
    }

    // 不留临时文件或锁文件。
    const entries = await readdir(root);
    assert.equal(
      entries.some((entry) => entry.includes('.tmp-') || entry === '.config.lock'),
      false,
    );
  }
});

test('恢复旧版待提交事务：丢弃预算而不撤销已安装的凭据', async (t) => {
  const root = await tempRoot(t);
  const secret = 'legacy-test-secret';
  const txnId = 'old-active';
  const userId = 'alice';
  // A pre-upgrade vault bound the ref to the full saved route, not the API root.
  const endpoint = { id: 'old-id', baseUrl: 'https://old.example.test/custom/v1/models' };
  const scopeTag = createHash('sha256')
    .update(
      JSON.stringify({ v: 1, user: userId, baseUrl: endpoint.baseUrl, endpointId: endpoint.id }),
    )
    .digest('hex')
    .slice(0, 32);
  const credentialRef = `capy:v1:${scopeTag}:${txnId}`;
  const entries = new Map([[`CapyAgent:${credentialRef}:${userId}`, secret]]);
  const vault = new KeyringCredentialVault({
    AsyncEntry: class {
      constructor(
        private readonly service: string,
        private readonly username: string,
      ) {}
      async getPassword(): Promise<string | null> {
        return entries.get(`${this.service}:${this.username}`) ?? null;
      }
      async setPassword(password: string): Promise<void> {
        entries.set(`${this.service}:${this.username}`, password);
      }
      async deletePassword(): Promise<boolean> {
        return entries.delete(`${this.service}:${this.username}`);
      }
    },
  });
  const at = new Date(NOW).toISOString();
  const legacyBudget = { maxSteps: 12, maxDurationMs: 600_000, maxTokens: 200_000 };
  const oldConfig = {
    schemaVersion: 2,
    rev: 2,
    language: 'zh-CN',
    endpoint: { ...endpoint, credentialRef },
    modelId: 'previous-model',
    selection: 'pinned',
    limits: { contextWindowTokens: null, maxOutputTokens: null },
    defaultBudget: legacyBudget,
    permissionMode: 'ask',
    rules: [],
    updatedAt: at,
  };
  const sortedJson = JSON.stringify(oldConfig, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    );
  });
  await writeFile(path.join(root, SETTINGS_FILE), JSON.stringify(oldConfig));
  const journalPath = path.join(root, CREDENTIAL_TRANSACTIONS_FILE);
  await writeFile(
    journalPath,
    JSON.stringify({
      schemaVersion: 1,
      transactions: [
        {
          txnId,
          oldRev: 1,
          rev: 2,
          stage: 'config_replaced',
          status: 'pending',
          newCredentialRef: credentialRef,
          createdCredentialRef: credentialRef,
          newEndpoint: endpoint,
          newConfigDigest: createHash('sha256').update(sortedJson).digest('hex'),
          changed: ['endpoint', 'credential', 'defaultBudget'],
          before: {},
          after: { endpoint, defaultBudget: legacyBudget },
          startedAt: at,
          updatedAt: at,
        },
      ],
    }),
  );

  const canonicalScope = credentialScopeForEndpoint({
    userId,
    endpointId: endpoint.id,
    baseUrl: 'https://old.example.test/custom/v1',
  });
  await assert.rejects(() => vault.read(canonicalScope, credentialRef), {
    detail: 'scope_mismatch',
  });
  const authority = new ConfigAuthority(root, { clock, vault, userId });
  const snapshot = await authority.snapshot(2);
  assert.deepEqual(snapshot.endpoint, {
    id: 'old-id',
    baseUrl: 'https://old.example.test/custom/v1',
  });
  assert.equal(snapshot.hasKey, true);
  assert.equal(await snapshot.resolveApiKey(), secret);
  const audit = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');
  assert.equal(JSON.parse(audit).txnId, txnId);
  assert.equal(audit.includes('defaultBudget'), false);
  assert.equal(audit.includes(secret), false);
  const recovered = JSON.parse(await readFile(journalPath, 'utf8'));
  assert.equal(recovered.transactions[0].status, 'committed');

  // A harmless write must not invalidate the historical ref; revocation still must.
  const canonical = await authority.save(2, { endpoint: { baseUrl: `${endpoint.baseUrl}/` } });
  assert.equal(canonical.rev, 2);
  await authority.save(2, { modelId: 'next-model' });
  assert.equal(await (await authority.snapshot(3)).resolveApiKey(), secret);
  await authority.save(3, { apiKey: null });
  assert.equal((await authority.read()).hasKey, false);
  assert.equal(entries.size, 0);
});

test('旧 rev 被拒且调用方输入与磁盘配置保持原样', async (t) => {
  const root = await tempRoot(t);
  const vault = new MemoryCredentialVault();
  const authority = new ConfigAuthority(root, { clock, actor: 'gui', vault });
  await authority.save(0, { modelId: 'model-1' });
  const fileBefore = await readFile(path.join(root, SETTINGS_FILE), 'utf8');
  const auditBefore = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');
  const patch = { limits: { contextWindowTokens: 32_768 } };
  const patchSnapshot = structuredClone(patch);

  await assert.rejects(
    () => authority.save(0, patch),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.STORE_VERSION_NOT_FOUND &&
      error.detail === 'stale_rev',
  );
  await assert.rejects(
    () => authority.snapshot(0),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND,
  );
  assert.deepEqual(patch, patchSnapshot);
  assert.equal(await readFile(path.join(root, SETTINGS_FILE), 'utf8'), fileBefore);
  assert.equal(await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8'), auditBefore);
});

test('changedOrigin（RF1）：A 改 B 后旧 Key 发往 B 的次数为 0', async (t) => {
  const endpointA = await startEndpoint(['model-a']);
  const endpointB = await startEndpoint(['model-b']);
  t.after(async () => {
    await endpointA.close();
    await endpointB.close();
  });
  const root = await tempRoot(t);
  const vault = new MemoryCredentialVault();
  const authority = new ConfigAuthority(root, { clock, actor: 'gui', vault });
  const oldKey = 'sk-OLD-KEY-A';
  const newKey = 'sk-NEW-KEY-B';

  const v1 = await authority.save(0, {
    endpoint: { baseUrl: `${endpointA.baseUrl}/` },
    apiKey: oldKey,
  });
  assert.equal(v1.hasKey, true);
  const snap1 = await authority.snapshot(1);
  const runtimeA = await runtimeForSnapshot(snap1)();
  await runtimeA.list();
  assert.equal(
    endpointA.authorizations.filter((header) => header === `Bearer ${oldKey}`).length,
    1,
  );

  // 切换地址到 B 并写入新 Key：旧引用不能携带、不能用于 B。
  const v2 = await authority.save(1, {
    endpoint: { baseUrl: endpointB.baseUrl },
    apiKey: newKey,
  });
  assert.equal(v2.rev, 2);
  assert.equal(v2.hasKey, true);
  const snap2 = await authority.snapshot(2);
  const runtimeB = await runtimeForSnapshot(snap2)();
  await runtimeB.list();
  assert.equal(
    endpointB.authorizations.filter((header) => header === `Bearer ${oldKey}`).length,
    0,
    'old key must never be sent to the new origin',
  );
  assert.equal(
    endpointB.authorizations.filter((header) => header === `Bearer ${newKey}`).length,
    1,
  );
  // 旧快照的凭据已被撤销：后续请求立即中止，不会把旧 Key 带到任何地址。
  await assert.rejects(
    () => snap1.resolveApiKey(),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.MODEL_AUTH_FAILED,
  );

  // 只改地址不带 Key：旧引用不回填到 B，配置 hasKey=false。
  const v3 = await authority.save(2, { endpoint: { baseUrl: `${endpointB.baseUrl}/models` } });
  assert.equal(v3.rev, 2, 'same values are a no-op');
  const v4 = await authority.save(2, {
    endpoint: { baseUrl: `${endpointB.baseUrl}/alt` },
  });
  assert.equal(v4.rev, 3);
  assert.equal(v4.hasKey, false);
  const snap3 = await authority.snapshot(3);
  await assert.rejects(
    () => snap3.resolveApiKey(),
    (error: unknown) => error instanceof CapyAgentError && error.code === ERROR.MODEL_AUTH_FAILED,
  );
  assert.equal(
    endpointB.authorizations.filter((header) => header === `Bearer ${oldKey}`).length,
    0,
  );
});

test('撤权立即生效，旧快照不热换模型或模型上下文设置', async (t) => {
  const root = await tempRoot(t);
  const vault = new MemoryCredentialVault();
  const authority = new ConfigAuthority(root, { clock, actor: 'gui', vault });
  await authority.save(0, {
    endpoint: { baseUrl: 'https://a.example.com/v1' },
    modelId: 'model-1',
    selection: 'pinned',
    limits: { contextWindowTokens: 8192, maxOutputTokens: 512 },
    apiKey: 'sk-key-1',
  });
  const snap = await authority.snapshot(1);
  assert.equal(await snap.resolveApiKey(), 'sk-key-1');
  assert.deepEqual(snap.limits, { contextWindowTokens: 8192, maxOutputTokens: 512 });
  assert.equal(snap.modelId, 'model-1');

  const view = await authority.save(1, {
    modelId: 'model-2',
    limits: { contextWindowTokens: 32_768, maxOutputTokens: 4096 },
    apiKey: null,
  });
  assert.equal(view.hasKey, false);
  assert.equal(view.credentialSource, 'none');
  // 旧快照保留旧模型配置（只读），但凭据撤销后立即拒绝后续解析。
  assert.equal(snap.modelId, 'model-1');
  assert.equal(snap.limits.contextWindowTokens, 8192);
  assert.equal(snap.view.rev, 1);
  await assert.rejects(
    () => snap.resolveApiKey(),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.MODEL_AUTH_FAILED &&
      error.detail === 'credential_revoked',
  );
  const doc = (await readStoredSettingsFile(root))?.doc;
  assert.equal(doc?.endpoint.credentialRef, undefined);
});

test('会话环境变量只绑定匹配 endpoint，不覆盖新地址且不落盘', async (t) => {
  const root = await tempRoot(t);
  const vault = new MemoryCredentialVault();
  const endpoint = { baseUrl: 'https://session.example.com/v1' };
  const bound = new ConfigAuthority(root, {
    clock,
    actor: 'cli',
    vault,
    sessionCredential: {
      apiKey: 'sk-SESSION-ONLY',
      baseUrl: 'https://session.example.com/v1/models/',
    },
  });
  await bound.save(0, { endpoint });
  const view = await bound.read();
  assert.equal(view.hasKey, true);
  assert.equal(view.credentialSource, 'session-env');
  const snap = await bound.snapshot(1);
  assert.equal(await snap.resolveApiKey(), 'sk-SESSION-ONLY');
  assert.equal(JSON.stringify(view).includes('sk-SESSION-ONLY'), false);

  // 绑定到新地址的会话库不会沿用旧绑定。
  const mismatched = new ConfigAuthority(root, {
    clock,
    actor: 'cli',
    vault,
    sessionCredential: {
      apiKey: 'sk-SESSION-ONLY',
      baseUrl: 'https://other.example.com/v1',
    },
  });
  const other = await mismatched.read();
  assert.equal(other.hasKey, false);
  assert.equal(other.credentialSource, 'none');

  const idOnly = new ConfigAuthority(root, {
    clock,
    vault,
    sessionCredential: { apiKey: 'sk-SESSION-ONLY', endpointId: view.endpoint.id },
  });
  assert.equal((await idOnly.read()).hasKey, false);

  // 会话密钥从未写入 settings/audit/transactions。
  const files = [SETTINGS_FILE, SETTINGS_AUDIT_FILE, CREDENTIAL_TRANSACTIONS_FILE];
  for (const file of files) {
    const content = await readFile(path.join(root, file), 'utf8').catch(() => '');
    assert.equal(content.includes('sk-SESSION-ONLY'), false);
  }
});

test('回退：恢复上个已核验配置；vault 引用不可读时要求重连且不恢复明文', async (t) => {
  const root = await tempRoot(t);
  const vault = new MemoryCredentialVault();
  const authority = new ConfigAuthority(root, { clock, actor: 'gui', vault });
  await authority.save(0, {
    modelId: 'model-1',
    limits: { maxOutputTokens: 512 },
  });
  await authority.save(1, {
    modelId: 'model-2',
    limits: { maxOutputTokens: 1024 },
  });
  const rolled = await authority.rollback();
  assert.equal(rolled.rev, 3);
  assert.equal(rolled.modelId, 'model-1');
  assert.equal(rolled.limits.maxOutputTokens, 512);

  // 凭据轮换后旧引用已回收：回退到旧配置时不能恢复明文，只能提示重连。
  await authority.save(3, {
    endpoint: { baseUrl: 'https://a.example.com/v1' },
    apiKey: 'sk-old-rolling',
  });
  await authority.save(4, {
    endpoint: { baseUrl: 'https://a.example.com/v1' },
    apiKey: 'sk-new-rolling',
  });
  const rolledCred = await authority.rollback();
  assert.equal(rolledCred.hasKey, false);
  assert.equal(rolledCred.credentialSource, 'none');
  const stored = await readFile(path.join(root, SETTINGS_FILE), 'utf8');
  assert.equal(stored.includes('sk-old-rolling'), false);
  assert.equal(stored.includes('sk-new-rolling'), false);
});

test('按版本淘汰目录/device/probe/recognizer 的 Promise（含 rejected）', async (t) => {
  const root = await tempRoot(t);
  const authority = new ConfigAuthority(root, {
    clock,
    actor: 'gui',
    vault: new MemoryCredentialVault(),
  });
  const calls: string[] = [];
  const resources = ['catalog', 'device', 'probe', 'recognizer'] as const;
  for (const resource of resources) {
    const p1 = authority.resourcePromise(resource, 'default', 1, async () => {
      calls.push(`${resource}:v1`);
      return `${resource}-v1`;
    });
    const p2 = authority.resourcePromise(resource, 'default', 1, async () => {
      calls.push(`${resource}:duplicate`);
      return `${resource}-duplicate`;
    });
    assert.equal(await p1, `${resource}-v1`);
    assert.equal(await p2, `${resource}-v1`);
  }
  assert.equal(calls.length, 4);

  // rejected Promise 不永久粘住：同版本下一次调用重试。
  let probeAttempts = 0;
  await assert.rejects(
    () =>
      authority.resourcePromise('probe', 'failing', 1, async () => {
        probeAttempts += 1;
        throw new Error('probe failed');
      }),
    /probe failed/,
  );
  const retried = await authority.resourcePromise('probe', 'failing', 1, async () => {
    probeAttempts += 1;
    return 'recovered';
  });
  assert.equal(retried, 'recovered');
  assert.equal(probeAttempts, 2);

  const oldPromises: Promise<string>[] = [];
  for (const resource of resources) {
    oldPromises.push(
      authority.resourcePromise(resource, 'old-run', 1, async () => {
        calls.push(`${resource}:old-run-v1`);
        return `${resource}-old`;
      }),
    );
  }
  // 版本前进：旧版本条目全部淘汰，新版本重新创建；旧 Promise 仍可独立完成。
  for (const resource of resources) {
    const fresh = await authority.resourcePromise(resource, 'old-run', 2, async () => {
      calls.push(`${resource}:v2`);
      return `${resource}-v2`;
    });
    assert.equal(fresh, `${resource}-v2`);
  }
  for (const promise of oldPromises) {
    assert.match(await promise, /-old$/);
  }
  assert.equal(authority.evictResourcePromisesBelow(3) >= 4, true);
});
