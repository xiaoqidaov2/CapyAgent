import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { createCredentialVault, MemoryCredentialVault } from '../../src/app/credential-vault.js';
import { createWorkPorts } from '../../src/cli/composition.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { SETTINGS_FILE } from '../../src/core/store/settings-store.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import {
  loadGuiRuntimeConfig,
  loadGuiWorkConfig,
  parseGuiRuntimeConfig,
  RealGuiService,
  RUNTIME_CONFIG_FILE,
} from '../../src/main/services/real-service.js';
import { loadModelConfig } from '../../src/model/config.js';

/**
 * 首启运行配置（gui-runtime.json）：读取、校验、原子保存与缓存失效。
 *
 * 配置是 GUI 真实运行的唯一入口；这里用真实临时数据根与真实档案文件，不替身
 * 解析逻辑。密钥文件只记录路径，测试用哨兵字符串证明内容不会跨 IPC 返回。
 */

const PROFILE = path.resolve('docs/g0-evidence/game-profile.json');
const GAME_ROOT = path.resolve('game');
const EXECUTABLE = path.join(GAME_ROOT, 'SlayTheSpire2.exe');
const SECRET = 'sk-SECRET-VALUE-MUST-NOT-LEAK';

function validConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    executable: EXECUTABLE,
    gameProfilePath: PROFILE,
    goalAssertions: [
      {
        kind: 'pixel',
        mode: 'point',
        color: '#7b1b15',
        region: { x: 0, y: 0, width: 1, height: 1 },
        point: { x: 0.05, y: 0.2 },
      },
    ],
    ...overrides,
  };
}

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'capyagent-runtimecfg-'));
}

function sink(): EventSink {
  return { runEvent: () => undefined, capabilityEvent: () => undefined };
}

test('get：缺文件返回 exists=false，不创建文件也不报错', async () => {
  const dataRoot = await tempRoot();
  try {
    const service = new RealGuiService({ sink: sink(), dataRoot });
    const got = await service.getRuntimeConfig();
    assert.equal(got.path, path.join(dataRoot, RUNTIME_CONFIG_FILE));
    assert.equal(got.exists, false);
    assert.equal(got.config, null);
    assert.equal(got.error, null);
    await assert.rejects(() => readFile(got.path, 'utf8'), { code: 'ENOENT' });
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('get：合法配置返回解析后的文档，apiKeyFile 只回路径不读内容', async () => {
  const dataRoot = await tempRoot();
  try {
    await writeFile(path.join(dataRoot, 'model-key.txt'), SECRET, 'utf8');
    await writeFile(
      path.join(dataRoot, RUNTIME_CONFIG_FILE),
      `${JSON.stringify(
        validConfig({
          hostIntegrity: 'high',
          recognizer: 'none',
          executableArgs: ['--windowed'],
          allowRoots: [GAME_ROOT],
          settleMs: 12,
          foreground: true,
          budget: { maxSteps: 3, maxDurationMs: 60_000, maxTokens: 50_000 },
          model: {
            baseUrl: 'https://api.deepseek.com',
            endpointId: 'legacy-endpoint',
            allowLoopback: true,
            modelId: 'auto',
            apiKeyFile: 'model-key.txt',
          },
        }),
        null,
        2,
      )}\n`,
      'utf8',
    );

    const service = new RealGuiService({ sink: sink(), dataRoot });
    const got = await service.getRuntimeConfig();
    assert.equal(got.exists, true);
    assert.equal(got.error, null);
    assert.ok(got.config !== null);
    const config = got.config as Record<string, unknown>;
    assert.equal(config.executable, EXECUTABLE);
    assert.deepEqual(config.executableArgs, ['--windowed']);
    assert.equal(config.gameProfilePath, PROFILE);
    assert.deepEqual(config.allowRoots, [GAME_ROOT]);
    assert.equal(config.hostIntegrity, 'high');
    assert.equal(config.recognizer, 'none');
    assert.equal(config.settleMs, 12);
    assert.equal(config.foreground, true);
    assert.equal('budget' in config, false);
    assert.deepEqual(config.model, {
      baseUrl: 'https://api.deepseek.com',
      modelId: 'auto',
      apiKeyFile: path.join(dataRoot, 'model-key.txt'),
    });
    assert.equal(JSON.stringify(got).includes(SECRET), false);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('get：非法 JSON 与字段缺失都返回结构化错误，不让 GUI 收到异常', async () => {
  const dataRoot = await tempRoot();
  try {
    await writeFile(path.join(dataRoot, RUNTIME_CONFIG_FILE), '{ not json', 'utf8');
    const service = new RealGuiService({ sink: sink(), dataRoot });
    const broken = await service.getRuntimeConfig();
    assert.equal(broken.exists, true);
    assert.equal(broken.config, null);
    assert.equal(broken.error?.code, ERROR.CONTRACT_PARAM_INVALID);
    assert.match(broken.error?.message ?? '', /JSON/);

    await writeFile(
      path.join(dataRoot, RUNTIME_CONFIG_FILE),
      JSON.stringify({ executable: 'C:/x.exe' }),
      'utf8',
    );
    const missing = await service.getRuntimeConfig();
    assert.equal(missing.config, null);
    assert.match(missing.error?.message ?? '', /gameProfilePath/);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('parseGuiRuntimeConfig：相对路径按 dataRoot 解析', async () => {
  const dataRoot = await tempRoot();
  try {
    const parsed = await parseGuiRuntimeConfig(
      {
        ...validConfig({ gameProfilePath: path.relative(dataRoot, PROFILE) }),
      },
      dataRoot,
    );
    assert.equal(parsed.gameProfilePath, PROFILE);
    assert.equal(parsed.executable, EXECUTABLE);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('save：合法配置原子写盘，保存后立刻可读且没有临时文件残留', async () => {
  const dataRoot = await tempRoot();
  try {
    const service = new RealGuiService({ sink: sink(), dataRoot });
    const config = validConfig({ model: { apiKeyFile: 'model-key.txt' } });
    const legacy = {
      ...config,
      budget: { maxSteps: 1, maxDurationMs: 1, maxTokens: 1, maxCostUsd: 0 },
      model: {
        apiKeyFile: 'model-key.txt',
        endpointId: 'legacy-endpoint',
        allowLoopback: true,
        apiKey: SECRET,
      },
    };
    const saved = await service.saveRuntimeConfig({ config: legacy });
    assert.equal(saved.path, path.join(dataRoot, RUNTIME_CONFIG_FILE));
    assert.equal(new Date(saved.savedAt).toISOString(), saved.savedAt);

    const onDisk = JSON.parse(await readFile(saved.path, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(onDisk, config);
    // 用户输入的相对路径原样落盘；解析时才按配置文件目录展开。
    assert.deepEqual(onDisk.model, { apiKeyFile: 'model-key.txt' });

    const leftovers = (await readdir(dataRoot)).filter((name) =>
      name.startsWith(`${RUNTIME_CONFIG_FILE}.tmp-`),
    );
    assert.deepEqual(leftovers, []);

    const got = await service.getRuntimeConfig();
    assert.equal((got.config as { executable: string }).executable, config.executable);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('editing recognizer settings preserves legacy file credentials and never overrides the selected provider', async (t) => {
  const dataRoot = await tempRoot();
  const authority = new ConfigAuthority(dataRoot, { vault: new MemoryCredentialVault() });
  const service = new RealGuiService({ dataRoot, authority, sink: sink() });
  t.after(async () => {
    await service.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  });
  await writeFile(path.join(dataRoot, 'model-key.txt'), SECRET, { mode: 0o600 });
  let authenticated = false;
  const server = createServer((req, res) => {
    authenticated = req.headers.authorization === `Bearer ${SECRET}`;
    res
      .writeHead(authenticated ? 200 : 401, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: 'old' }] }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const model = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    modelId: 'old',
    apiKeyFile: 'model-key.txt',
  };
  const { path: file } = await service.saveRuntimeConfig({
    config: validConfig({ model, recognizer: 'none' }),
  });
  assert.equal((await authority.read()).rev, 0);
  const parsed = await parseGuiRuntimeConfig(JSON.parse(await readFile(file, 'utf8')), dataRoot);
  await createWorkPorts({
    dataRoot,
    allowRoots: [dataRoot],
    events: { emit: () => undefined },
    clock: { now: Date.now },
    unattended: true,
    model: parsed.model,
  });
  assert.equal(authenticated, true);
  const saved = await authority.save(0, {
    endpoint: { baseUrl: 'https://new.example/v1' },
    apiKey: 'active-credential',
  });
  await service.saveRuntimeConfig({ config: validConfig({ model }) });
  assert.equal((await authority.read()).rev, saved.rev);
  const snapshot = await authority.snapshot(saved.rev);
  assert.equal(snapshot.endpoint.baseUrl, 'https://new.example/v1');
  assert.equal(await snapshot.resolveApiKey(), 'active-credential');
});

test('save：校验失败不落盘，旧文件保持原样', async () => {
  const dataRoot = await tempRoot();
  try {
    const file = path.join(dataRoot, RUNTIME_CONFIG_FILE);
    await writeFile(file, JSON.stringify(validConfig()), 'utf8');
    const before = await readFile(file, 'utf8');

    const service = new RealGuiService({ sink: sink(), dataRoot });
    await assert.rejects(
      () => service.saveRuntimeConfig({ config: validConfig({ goalAssertions: [] }) }),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
        assert.match(error.message, /goalAssertions/);
        assert.equal(error.detail, 'goalAssertions');
        return true;
      },
    );
    assert.equal(await readFile(file, 'utf8'), before);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('save：写盘失败不留半文件，目标保持原状', async () => {
  const dataRoot = await tempRoot();
  try {
    const target = path.join(dataRoot, RUNTIME_CONFIG_FILE);
    await mkdir(target);
    const service = new RealGuiService({ sink: sink(), dataRoot });
    await assert.rejects(
      () => service.saveRuntimeConfig({ config: validConfig() }),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.code, ERROR.STORE_ATOMIC_WRITE_FAILED);
        return true;
      },
    );
    const leftovers = (await readdir(dataRoot)).filter((name) =>
      name.startsWith(`${RUNTIME_CONFIG_FILE}.tmp-`),
    );
    assert.deepEqual(leftovers, []);
    assert.equal((await stat(target)).isDirectory(), true);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('budget:get reports zero usage without reading malformed runtime config', async () => {
  const dataRoot = await tempRoot();
  try {
    await writeFile(path.join(dataRoot, RUNTIME_CONFIG_FILE), '{ invalid json', 'utf8');
    const service = new RealGuiService({ sink: sink(), dataRoot });
    assert.deepEqual(await service.getBudget({}), {
      snapshot: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
    });
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('model discovery can use the stored key after reopening, but only at the same endpoint', {
  skip: process.platform !== 'linux' && process.platform !== 'darwin',
}, async (t) => {
  const dataRoot = await tempRoot();
  const openServices = new Set<RealGuiService>();
  try {
    const requests: { url: string | undefined; authorization: string | undefined }[] = [];
    const server = createServer((request, response) => {
      requests.push({ url: request.url, authorization: request.headers.authorization });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          data: [{ id: 'stored-model', context_window: 32768, max_output_tokens: 4096 }],
        }),
      );
    });
    const ready = Promise.withResolvers<void>();
    server.once('error', ready.reject);
    server.listen(0, '127.0.0.1', ready.resolve);
    await ready.promise;
    t.after(async () => {
      const stopped = Promise.withResolvers<void>();
      server.close((error) => (error === undefined ? stopped.resolve() : stopped.reject(error)));
      server.closeAllConnections();
      await stopped.promise;
    });
    const address = server.address();
    assert.ok(address !== null && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const open = async () => {
      const { vault } = await createCredentialVault({ dataRoot, backend: 'private-file' });
      const service = new RealGuiService({ sink: sink(), dataRoot, vault });
      openServices.add(service);
      return service;
    };
    const initial = await open();
    const staged = await initial.stageModel({ baseUrl, revision: 0, apiKey: SECRET }, 'old-window');
    initial.releaseModelSender('old-window');
    await initial.dispose();
    openServices.delete(initial);

    const reopened = await open();
    const state = await reopened.getRuntimeConfig();
    assert.equal(state.modelRevision, staged.revision);
    assert.equal(state.credential.hasKey, true);
    assert.equal(state.modelSettings?.baseUrl, baseUrl);
    assert.equal('endpointId' in (state.modelSettings ?? {}), false);

    const discovery = await reopened.discoverModels(
      { baseUrl: `${baseUrl}/`, revision: staged.revision },
      'new-window',
    );
    assert.deepEqual(
      discovery.models.map((model) => model.id),
      ['stored-model'],
    );
    const other = await reopened.discoverModels(
      { baseUrl: `${baseUrl}/different`, revision: staged.revision },
      'new-window',
    );
    assert.equal(other.errorCode, 'credential_scope_mismatch');
    const released = await reopened.discoverModels(
      { baseUrl, revision: staged.revision, credentialId: staged.credentialId },
      'new-window',
    );
    assert.equal(released.errorCode, 'credential_missing');
    assert.deepEqual(requests, [{ url: '/v1/models', authorization: `Bearer ${SECRET}` }]);
    assert.equal(JSON.stringify([state, discovery, other, released]).includes(SECRET), false);
  } finally {
    try {
      await Promise.all([...openServices].map((service) => service.dispose()));
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  }
});

test('staged discovery uses the same scoped session override as later discovery and execution', async (t) => {
  const root = await tempRoot();
  const auth: string[] = [];
  const server = createServer((req, res) => {
    auth.push(req.headers.authorization ?? '');
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: 'allowed' }] }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const authority = new ConfigAuthority(root, {
    vault: new MemoryCredentialVault(),
    sessionCredential: { apiKey: 'override-test-only', baseUrl },
  });
  const service = new RealGuiService({ dataRoot: root, authority, sink: sink() });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await service.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const staged = await service.stageModel({ baseUrl, revision: 0, apiKey: SECRET }, 'sender');
  const request = { baseUrl, revision: staged.revision };
  await service.discoverModels({ ...request, credentialId: staged.credentialId }, 'sender');
  await service.discoverModels(request, 'sender');
  const snapshot = await authority.snapshot(staged.revision);
  assert.equal(await snapshot.resolveApiKey(), 'override-test-only');
  assert.deepEqual(auth, ['Bearer override-test-only', 'Bearer override-test-only']);
});

test('closing a window during key commit does not recreate its credential handle', async (t) => {
  const dataRoot = await tempRoot();
  const committed = Promise.withResolvers<void>();
  const resumeStage = Promise.withResolvers<void>();
  const authority = new ConfigAuthority(dataRoot, { vault: new MemoryCredentialVault() });
  const service = new RealGuiService({ sink: sink(), dataRoot, authority });
  const save = authority.save.bind(authority);
  t.mock.method(authority, 'save', async (...args: Parameters<typeof save>) => {
    const view = await save(...args);
    committed.resolve();
    await resumeStage.promise;
    return view;
  });
  const baseUrl = 'https://models.example/v1';
  const staged = service.stageModel({ baseUrl, revision: 0, apiKey: SECRET }, 'closing-window');
  try {
    await Promise.race([committed.promise, staged]);
    service.releaseModelSender('closing-window');
    resumeStage.resolve();
    await assert.rejects(staged, { detail: 'sender_released' });
    const view = await authority.read();
    assert.equal(view.endpoint.baseUrl, baseUrl);
    assert.equal(view.hasKey, true);
  } finally {
    resumeStage.resolve();
    await staged.catch(() => undefined);
    await service.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('单一配置源：ConfigAuthority 只写 settings.json v2，不双写 gui-runtime.json', async () => {
  const dataRoot = await tempRoot();
  try {
    const history = `${JSON.stringify(validConfig({ model: { apiKeyFile: 'legacy-key.txt' } }), null, 2)}\n`;
    const runtimeFile = path.join(dataRoot, RUNTIME_CONFIG_FILE);
    await writeFile(runtimeFile, history, 'utf8');
    const clock = { now: () => 1_767_000_000_000 };
    const authority = new ConfigAuthority(dataRoot, {
      clock,
      actor: 'gui',
      vault: new MemoryCredentialVault(),
    });
    const view = await authority.save(0, {
      endpoint: { baseUrl: 'https://a.example.com/v1' },
      modelId: 'vision-b',
      selection: 'pinned',
      apiKey: 'sk-config-authority-key',
    });
    assert.equal(view.rev, 1);
    assert.equal(view.hasKey, true);
    assert.equal(await readFile(runtimeFile, 'utf8'), history, 'gui-runtime.json is history only');
    const stored = JSON.parse(await readFile(path.join(dataRoot, SETTINGS_FILE), 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal(stored.schemaVersion, 2);
    assert.equal(JSON.stringify(stored).includes('sk-config-authority-key'), false);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('model config：会话环境变量按 endpoint 绑定，不扫描 .secrets，不回退到新地址', async () => {
  const saved = {
    CAPYAGENT_SESSION_API_KEY: process.env.CAPYAGENT_SESSION_API_KEY,
    CAPYAGENT_SESSION_BASE_URL: process.env.CAPYAGENT_SESSION_BASE_URL,
    CAPYAGENT_SESSION_ENDPOINT_ID: process.env.CAPYAGENT_SESSION_ENDPOINT_ID,
    CAPYAGENT_API_KEY: process.env.CAPYAGENT_API_KEY,
    CAPYAGENT_BASE_URL: process.env.CAPYAGENT_BASE_URL,
    CAPYAGENT_ENDPOINT_ID: process.env.CAPYAGENT_ENDPOINT_ID,
    CAPYAGENT_SECRETS_DIR: process.env.CAPYAGENT_SECRETS_DIR,
  };
  const restore = (): void => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const dataRoot = await tempRoot();
  try {
    process.env.CAPYAGENT_SECRETS_DIR = dataRoot;
    await writeFile(path.join(dataRoot, 'model-key'), 'sk-PLAINTEXT-FILE\n', 'utf8');
    delete process.env.CAPYAGENT_SESSION_API_KEY;
    delete process.env.CAPYAGENT_SESSION_BASE_URL;
    delete process.env.CAPYAGENT_SESSION_ENDPOINT_ID;
    delete process.env.CAPYAGENT_API_KEY;
    delete process.env.CAPYAGENT_BASE_URL;
    delete process.env.CAPYAGENT_ENDPOINT_ID;

    assert.throws(
      () => loadModelConfig({ baseUrl: 'https://a.example.com/v1', endpointId: 'ep-a' }),
      /no model API key/,
    );

    process.env.CAPYAGENT_SESSION_API_KEY = 'sk-session-bound';
    process.env.CAPYAGENT_SESSION_BASE_URL = 'https://b.example.com:443/v1/';
    process.env.CAPYAGENT_SESSION_ENDPOINT_ID = 'ep-b';
    const matched = loadModelConfig({
      baseUrl: 'https://b.example.com/v1',
      endpointId: 'ep-b',
    });
    assert.equal(matched.apiKey, 'sk-session-bound');
    assert.equal(matched.credentialSource, 'session-env');
    assert.equal(matched.baseUrl, 'https://b.example.com/v1');

    assert.throws(
      () => loadModelConfig({ baseUrl: 'https://c.example.com/v1', endpointId: 'ep-b' }),
      /no model API key/,
      'global/session env key must never fall back to a new origin',
    );
    assert.throws(
      () => loadModelConfig({ baseUrl: 'https://b.example.com/v1', endpointId: 'ep-other' }),
      /no model API key/,
      'session binding is tied to the declared endpoint id',
    );
  } finally {
    restore();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('demo：get 返回示例预填，但绝不写真实文件', async () => {
  const service = new DemoGuiService(sink());
  const got = await service.getRuntimeConfig();
  assert.equal(got.exists, false);
  assert.ok(got.config !== null);
  assert.equal(typeof (got.config as { executable?: unknown }).executable, 'string');
  await assert.rejects(
    () => service.saveRuntimeConfig({ config: validConfig() }),
    (error: unknown) => {
      assert.ok(error instanceof CapyAgentError);
      assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
      return true;
    },
  );
});

test('配置审查：未知/拼错字段当场报错定位，不静默忽略也不在保存时悄悄删', async () => {
  const dataRoot = await tempRoot();
  try {
    await assert.rejects(
      () => parseGuiRuntimeConfig(validConfig({ modelTimeout: 5000 }), dataRoot),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.detail, 'modelTimeout');
        assert.match(error.message, /未知字段 modelTimeout/);
        return true;
      },
    );
    await assert.rejects(
      () =>
        parseGuiRuntimeConfig(validConfig({ model: { baseURL: 'https://x.example' } }), dataRoot),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.detail, 'model.baseURL');
        return true;
      },
    );
    // work 读取同一文件：未知字段同样拒绝，不能因为 work 不用就放过。
    await writeFile(
      path.join(dataRoot, RUNTIME_CONFIG_FILE),
      JSON.stringify({ modelTimeout: 5000 }),
      'utf8',
    );
    await assert.rejects(() => loadGuiWorkConfig(dataRoot), /未知字段 modelTimeout/);
    // 已退役旧字段仍识别剥离，不误报未知（见上方 legacy 保存用例）。
    const parsed = await parseGuiRuntimeConfig(
      validConfig({ budget: { maxSteps: 1 }, model: { endpointId: 'legacy' } }),
      dataRoot,
    );
    assert.equal(parsed.executable, EXECUTABLE);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('配置审查：model/foreground/allowRoots 类型写错不静默当默认', async () => {
  const dataRoot = await tempRoot();
  try {
    const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ model: 'https://x.example' }, 'model'],
      [{ foreground: 'yes' }, 'foreground'],
      [{ allowRoots: [''] }, 'allowRoots'],
      [{ allowRoots: ['   '] }, 'allowRoots'],
    ];
    for (const [overrides, detail] of cases) {
      await assert.rejects(
        () => parseGuiRuntimeConfig(validConfig(overrides), dataRoot),
        (error: unknown) => {
          assert.ok(error instanceof CapyAgentError);
          assert.equal(error.detail, detail);
          return true;
        },
      );
    }
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('配置审查：只有真缺文件才是未接线，读错误不误报', async () => {
  const dataRoot = await tempRoot();
  try {
    await assert.rejects(
      () => loadGuiRuntimeConfig(dataRoot),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.detail, 'unwired');
        return true;
      },
    );
    // 目标是目录：读失败不是缺文件，不能报 unwired 把人带偏去重填。
    await mkdir(path.join(dataRoot, RUNTIME_CONFIG_FILE));
    await assert.rejects(
      () => loadGuiRuntimeConfig(dataRoot),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.notEqual(error.detail, 'unwired');
        assert.match(error.message, /读取 gui-runtime\.json 失败/);
        return true;
      },
    );
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('配置审查：加载失败不缓存，补好文件后同进程直接重试成功', async () => {
  const dataRoot = await tempRoot();
  const service = new RealGuiService({ sink: sink(), dataRoot });
  try {
    await assert.rejects(
      () => service.startRecording({ goalText: 't76' }),
      (error: unknown) => {
        assert.ok(error instanceof CapyAgentError);
        assert.equal(error.detail, 'unwired');
        return true;
      },
    );
    // 用户按报错手写补好配置（不经面板保存、不重启）：下一次必须重新读文件，
    // 走到下一道门（未绑定窗口），而不是继续拿旧失败报 unwired。
    await writeFile(
      path.join(dataRoot, RUNTIME_CONFIG_FILE),
      JSON.stringify(validConfig()),
      'utf8',
    );
    await assert.rejects(() => service.startRecording({ goalText: 't76' }), /尚未绑定窗口/);
  } finally {
    await service.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
