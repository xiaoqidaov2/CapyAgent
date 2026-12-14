import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import { DEFAULT_RERUN_BUDGET } from '../../src/core/workflow/runner.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import {
  parseGuiRuntimeConfig,
  RealGuiService,
  RUNTIME_CONFIG_FILE,
} from '../../src/main/services/real-service.js';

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
    budget: { maxSteps: 3, maxDurationMs: 60_000, maxTokens: 50_000 },
    ...overrides,
  };
}

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'lingyi-runtimecfg-'));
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
          model: {
            baseUrl: 'https://api.deepseek.com',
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
    assert.deepEqual(config.budget, { maxSteps: 3, maxDurationMs: 60_000, maxTokens: 50_000 });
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
    const saved = await service.saveRuntimeConfig({ config });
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
        assert.ok(error instanceof LingyiError);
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
        assert.ok(error instanceof LingyiError);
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

test('budget：work 读工作配置、rerun 用复跑默认，窗口配置损坏不退回默认值', async () => {
  const dataRoot = await tempRoot();
  try {
    // 只带 budget 的文件对 work 合法、对窗口运行缺必填字段。输入区没有模式，
    // 需要窗口配置；损坏时显式报错，不能悄悄退回 12 步掩盖配置问题。
    await writeFile(
      path.join(dataRoot, RUNTIME_CONFIG_FILE),
      JSON.stringify({ budget: { maxSteps: 16, maxDurationMs: 600_000, maxTokens: 200_000 } }),
      'utf8',
    );
    const service = new RealGuiService({ sink: sink(), dataRoot });
    await assert.rejects(
      () => service.getBudget({}),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
        return true;
      },
    );
    assert.equal((await service.getBudget({ mode: 'work' })).policy.maxSteps, 16);
    assert.deepEqual((await service.getBudget({ mode: 'rerun' })).policy, DEFAULT_RERUN_BUDGET);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('save：清掉配置缓存，保存后预算读取拿到新值', async () => {
  const dataRoot = await tempRoot();
  try {
    const file = path.join(dataRoot, RUNTIME_CONFIG_FILE);
    await writeFile(file, JSON.stringify(validConfig()), 'utf8');
    const service = new RealGuiService({ sink: sink(), dataRoot });
    const before = await service.getBudget({});
    assert.equal(before.policy.maxSteps, 3);

    await service.saveRuntimeConfig({
      config: validConfig({
        budget: { maxSteps: 9, maxDurationMs: 60_000, maxTokens: 50_000 },
      }),
    });
    const after = await service.getBudget({});
    assert.equal(after.policy.maxSteps, 9);
    await service.dispose();
  } finally {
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
      assert.ok(error instanceof LingyiError);
      assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
      return true;
    },
  );
});
