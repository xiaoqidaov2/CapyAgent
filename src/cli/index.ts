#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { ERROR, LingyiError } from '../contracts/errors.js';
import { type Trace, traceSchema } from '../contracts/trace.js';
import { compile } from '../core/compiler/compile.js';
import { AssetStore } from '../core/store/asset-store.js';
import { exportPackage, importPackage } from '../core/store/package-io.js';
import { SettingsStore } from '../core/store/settings-store.js';
import { type TemplateRegion, TemplateStore } from '../core/store/template-store.js';

/**
 * `lingyi` CLI 入口（PRD §3.1、TRD §8.10 LY-11）。
 *
 * 命令：`run`、`compile`、`list`、`publish`、`rollback`、`review`、`export`、`import`、
 * `template`（模板资产的增删查与裁剪）、`settings`（非敏感设置读写）。
 * 退出码只有 0（成功）与 1（失败）；失败先打印错误码，再打印可读原因。
 *
 * `run` 需要组合根（Issue #25）把设备、模型、观察与授权接起来。本入口不复制那套
 * 装配：默认实现按需加载同目录的 `composition.js` 并调用其 `runOnce()`。组合根尚未
 * 合并时命令明确失败，不假装跑过一次。
 */

export type CliIO = {
  out(line: string): void;
  err(line: string): void;
};

export type RunCommandArgs = {
  /** `run` 之后原样转发给 run.ts 的参数（`--root` 已翻译成数据根映射）。 */
  readonly argv: readonly string[];
};

export type RunExecutor = (args: RunCommandArgs) => Promise<number>;

export type CliDeps = {
  readonly io?: CliIO;
  readonly createStore?: (root: string) => AssetStore;
  readonly now?: () => Date;
  readonly run?: RunExecutor;
};

type Flags = Map<string, string>;

type ParsedArgs = {
  command: string;
  positionals: string[];
  flags: Flags;
  /** 命令之后的原始 token；`run` 用它整段转发，避免经过 Flags 丢顺序或丢重复项。 */
  rest: string[];
};

const USAGE = `lingyi — 本地资产生命周期

用法:
  lingyi run --executable <path> --game-profile <file> --goal <text> [run options]
  lingyi run --resume <runId> --executable <path> --game-profile <file> --goal <text>
                            [--goal-assertion <json>]... [--data-root <dir>] [run options]
                           从该 run 的最新 checkpoint 重建（先重新观察；预算续接）
  lingyi run --help        列出 run 的全部旗标
  lingyi work --workspace <dir> --goal <text> [--session <id>] [--data-root <dir>] [options]
                           无游戏窗口的工作区 run；同一 session 连续多轮共享历史
  lingyi work --help       列出 work 的全部旗标
  lingyi record --executable <path> --game-profile <file> [--data-root <dir>] [--out <dir>] [--goal <text>]
                           人工录制：Ctrl+Alt+F12 停止，产出 trace.jsonl + trace.json
  lingyi compile --trace <path> --out <id> [--version <semver>] [--name <text>] [--progress-fields a,b]
  lingyi list [--kind workflow|skill|profile] [--status candidate|published|stale|archived]
  lingyi publish <id> <version>
  lingyi rollback <id> <version>
  lingyi review <candidateId> --approve|--reject [--reviewer <id>] [--reason <text>] [--ack-dangerous <stepId,...>]
  lingyi export <id> <version> --out <file>
  lingyi import <file>
  lingyi template add --id <id> --file <png> [--root <dir>]
  lingyi template crop --id <id> --frame <png> --region x,y,w,h [--root <dir>]
  lingyi template list [--root <dir>]
  lingyi template remove --id <id> [--root <dir>]
  lingyi settings get [--root <dir>]
  lingyi settings set [--model-profile <name>]
                            [--max-steps <n> --max-duration-ms <n> --max-tokens <n>]
                            [--language zh-CN] [--root <dir>]
                           非敏感设置；写入追加 settings-audit.jsonl

全局:
  --root <dir>   数据根，默认 $LINGYI_DATA_ROOT 或当前目录
  --help         显示本帮助
`;

class UsageError extends Error {}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Flags = new Map();
  let command: string | undefined;
  let commandIndex: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') {
      flags.set('help', 'true');
      continue;
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const equals = body.indexOf('=');
      if (equals >= 0) {
        flags.set(body.slice(0, equals), body.slice(equals + 1));
        continue;
      }
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        flags.set(body, 'true');
        continue;
      }
      flags.set(body, value);
      index += 1;
      continue;
    }
    if (command === undefined) {
      command = arg;
      commandIndex = index;
    } else positionals.push(arg);
  }
  if (command === undefined) {
    if (flags.has('help')) return { command: 'help', positionals, flags, rest: [] };
    throw new UsageError('缺少命令');
  }
  return {
    command,
    positionals,
    flags,
    rest: commandIndex === undefined ? [] : argv.slice(commandIndex + 1),
  };
}

function requireFlag(flags: Flags, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value === 'true' || value.length === 0) {
    throw new UsageError(`缺少 --${name}`);
  }
  return value;
}

function optionalFlag(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return value === undefined || value === 'true' ? undefined : value;
}

/** 正整数旗标；`settings set` 的三个预算字段与将来同类参数共用。 */
function positiveIntFlag(flags: Flags, name: string): number | undefined {
  const raw = optionalFlag(flags, name);
  if (raw === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new UsageError(`--${name} 必须是正整数，收到 ${raw}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new UsageError(`--${name} 超出安全整数范围，收到 ${raw}`);
  }
  return value;
}

function resolveRoot(flags: Flags, cwd: string): string {
  return path.resolve(cwd, optionalFlag(flags, 'root') ?? process.env.LINGYI_DATA_ROOT ?? '.');
}

function isMissingComposition(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ERR_MODULE_NOT_FOUND' &&
    String('message' in error ? error.message : '').includes('composition')
  );
}

async function defaultRun(args: RunCommandArgs): Promise<number> {
  // 静态 import 会拖慢其它六个命令的启动；`run` 是唯一需要组合根的。
  const specifier = './run.js';
  try {
    const module = (await import(specifier)) as Record<string, unknown>;
    const main = module.main;
    if (typeof main !== 'function') {
      throw new Error('run.js must export main(argv): Promise<number>');
    }
    // run.ts 自己解析 argv 与用法；这里一个参数都不解释，只补上命令名。
    return await (main as (argv: readonly string[]) => Promise<number>)(['run', ...args.argv]);
  } catch (error) {
    if (isMissingComposition(error)) {
      throw new Error('run is not wired in this build: src/cli/run.ts is missing');
    }
    throw error;
  }
}

/**
 * 把 `run` 之后的原始 token 交给 run.ts。
 *
 * 只翻译全局 `--root`：`--root X` → `--data-root X`，必要时再补 `--allow-root X`
 * （run.ts 在没有 `--allow-root` 时默认把数据根加入允许列表，所以用户自己给了
 * `--data-root` 就不再补）。其它旗标一律原样保留，包括未知旗标与 `--exe-arg`
 * 后面以 `--` 开头的值——`Flags` 是 Map，重复项和顺序都会丢，不能拿它转发。
 */
function forwardRunArgv(rest: readonly string[], root: string): string[] {
  const forwarded: string[] = [];
  let hasDataRoot = false;
  let hasAllowRoot = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === undefined) continue;
    if (arg === '--root') {
      const value = rest[index + 1];
      if (value !== undefined && !value.startsWith('--')) index += 1;
      continue;
    }
    if (arg.startsWith('--root=')) continue;
    if (arg === '--data-root' || arg.startsWith('--data-root=')) hasDataRoot = true;
    if (arg === '--allow-root' || arg.startsWith('--allow-root=')) hasAllowRoot = true;
    forwarded.push(arg);
  }
  const mapped: string[] = [];
  if (!hasDataRoot) mapped.push('--data-root', root);
  if (!hasAllowRoot && !hasDataRoot) mapped.push('--allow-root', root);
  return [...mapped, ...forwarded];
}

/* ------------------------------------------------------------------ commands */

async function commandCompile(
  flags: Flags,
  store: AssetStore,
  now: () => Date,
  io: CliIO,
): Promise<number> {
  const tracePath = requireFlag(flags, 'trace');
  const out = requireFlag(flags, 'out');
  const version = optionalFlag(flags, 'version') ?? '0.1.0';
  const name = optionalFlag(flags, 'name') ?? out;
  const progressFields = (optionalFlag(flags, 'progress-fields') ?? '')
    .split(',')
    .map((field) => field.trim())
    .filter((field) => field.length > 0);

  let trace: Trace;
  try {
    trace = traceSchema.parse(JSON.parse(await readFile(tracePath, 'utf8')));
  } catch (cause) {
    if (cause instanceof LingyiError) throw cause;
    throw new LingyiError(
      ERROR.CONTRACT_VALIDATION_FAILED,
      `cannot read or parse trace ${tracePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }

  const result = compile(trace, {
    workflowId: out,
    workflowName: name,
    version,
    createdAt: now().toISOString(),
    origin: 'compile',
    ...(progressFields.length === 0 ? {} : { confirmedProgressFields: progressFields }),
  });
  if (!result.ok) {
    io.err(`${result.code}/${result.detail}: compile rejected ${tracePath}`);
    return 1;
  }

  const record = await store.saveCandidate(result.candidate);
  io.out(
    JSON.stringify(
      {
        id: record.assetId,
        version: record.version,
        contentHash: record.contentHash,
        candidateId: result.candidate.candidateId,
        publishBlockers: record.publishBlockers,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function commandList(flags: Flags, store: AssetStore, io: CliIO): Promise<number> {
  const kind = optionalFlag(flags, 'kind');
  if (kind !== undefined && kind !== 'workflow' && kind !== 'skill' && kind !== 'profile') {
    throw new UsageError(`--kind must be workflow, skill or profile, got ${kind}`);
  }
  const status = optionalFlag(flags, 'status');
  if (
    status !== undefined &&
    status !== 'candidate' &&
    status !== 'published' &&
    status !== 'stale' &&
    status !== 'archived'
  ) {
    throw new UsageError(`--status is not a known value: ${status}`);
  }
  const assets = await store.list({
    ...(kind === undefined ? {} : { kind }),
    ...(status === undefined ? {} : { status }),
  });
  io.out(JSON.stringify(assets, null, 2));
  return 0;
}

async function commandPublish(
  positionals: string[],
  store: AssetStore,
  io: CliIO,
): Promise<number> {
  const [id, version] = positionals;
  if (id === undefined || version === undefined) {
    throw new UsageError('用法: lingyi publish <id> <version>');
  }
  const ref = await store.publish(id, version);
  io.out(JSON.stringify(ref, null, 2));
  return 0;
}

async function commandRollback(
  positionals: string[],
  store: AssetStore,
  io: CliIO,
): Promise<number> {
  const [id, version] = positionals;
  if (id === undefined || version === undefined) {
    throw new UsageError('用法: lingyi rollback <id> <version>');
  }
  const ref = await store.rollback(id, version);
  io.out(JSON.stringify(ref, null, 2));
  return 0;
}

async function commandReview(
  positionals: string[],
  flags: Flags,
  store: AssetStore,
  now: () => Date,
  io: CliIO,
): Promise<number> {
  const [candidateId] = positionals;
  if (candidateId === undefined) {
    throw new UsageError('用法: lingyi review <candidateId> --approve|--reject');
  }
  const approve = flags.get('approve') === 'true';
  const reject = flags.get('reject') === 'true';
  if (approve === reject) {
    throw new UsageError('review 需要且只能指定 --approve 或 --reject');
  }
  const actor = optionalFlag(flags, 'reviewer') ?? 'cli:reviewer';
  const at = now().toISOString();
  const reason = optionalFlag(flags, 'reason');
  const acknowledged = (optionalFlag(flags, 'ack-dangerous') ?? '')
    .split(',')
    .map((stepId) => stepId.trim())
    .filter((stepId) => stepId.length > 0);
  if (reject) {
    const record = await store.candidates.reject(candidateId, {
      actor,
      at,
      ...(reason === undefined ? {} : { reason }),
    });
    io.out(
      JSON.stringify(
        {
          candidateId: record.candidateId,
          status: record.status,
          reviewRef: record.reviewRef,
          publishBlockers: record.publishBlockers,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  if (flags.has('runs') || flags.has('pass-rate')) {
    throw new UsageError(
      '--runs/--pass-rate 已移除：验证结果只能由发布前的复跑执行器写入逐次证据，审查不能手填数字打开发布门',
    );
  }
  const record = await store.candidates.approve(candidateId, {
    actor,
    at,
    ...(acknowledged.length === 0 ? {} : { acknowledgedDangerousStepIds: acknowledged }),
  });
  io.out(
    JSON.stringify(
      {
        candidateId: record.candidateId,
        status: record.status,
        reviewRef: record.reviewRef,
        publishBlockers: record.publishBlockers,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function commandExport(
  positionals: string[],
  flags: Flags,
  store: AssetStore,
  io: CliIO,
): Promise<number> {
  const [id, version] = positionals;
  if (id === undefined || version === undefined) {
    throw new UsageError('用法: lingyi export <id> <version> --out <file>');
  }
  const out = requireFlag(flags, 'out');
  const files = await store.exportFiles(id, version);
  const exported = exportPackage(id, version, files);
  await writeFile(out, exported.bytes);
  io.out(
    JSON.stringify(
      {
        path: path.resolve(out),
        bytes: exported.bytes.byteLength,
        packageSha256: exported.checks.packageSha256,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function commandImport(positionals: string[], store: AssetStore, io: CliIO): Promise<number> {
  const [file] = positionals;
  if (file === undefined) throw new UsageError('用法: lingyi import <file>');
  const bytes = new Uint8Array(await readFile(file));
  const imported = importPackage(bytes, { source: path.basename(file) });
  if (!imported.result.ok) {
    const failure = imported.result.checks.find((check) => !check.passed);
    const code = failure?.code ?? ERROR.SKILL_PACKAGE_INVALID;
    io.err(
      `${code}${failure?.detail === undefined ? '' : `/${failure.detail}`}: ${imported.result.warnings.join('; ')}`,
    );
    return 1;
  }
  const id = imported.result.skillId;
  const version = imported.result.version;
  if (id === undefined || version === undefined) {
    io.err(
      `${ERROR.SKILL_PACKAGE_INVALID}: package has no manifest.json or workflow.json to identify the asset`,
    );
    return 1;
  }
  const record = await store.save({
    id,
    version,
    kind: imported.kind ?? 'skill',
    files: imported.files.map((entry) => ({ path: entry.path, data: entry.data })),
    publishBlockers: [],
  });
  io.out(
    JSON.stringify(
      {
        ...imported.result,
        contentHash: record.contentHash,
      },
      null,
      2,
    ),
  );
  return 0;
}

function parseTemplateRegion(raw: string): TemplateRegion {
  const parts = raw.split(',').map((part) => part.trim());
  if (parts.length !== 4) {
    throw new UsageError(`--region must be x,y,width,height, got ${raw}`);
  }
  const [x, y, width, height] = parts.map(Number);
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height)
  ) {
    throw new UsageError(`--region must be four integers x,y,width,height, got ${raw}`);
  }
  return { x, y, width, height };
}

/** `lingyi template …`：模板落在 `<dataRoot>/templates/<id>.png`，即设备层注册的目录。 */
async function commandTemplate(
  positionals: string[],
  flags: Flags,
  root: string,
  io: CliIO,
): Promise<number> {
  const store = new TemplateStore(root);
  const [action] = positionals;
  switch (action) {
    case 'add': {
      const id = requireFlag(flags, 'id');
      const file = requireFlag(flags, 'file');
      const png = new Uint8Array(await readFile(file));
      io.out(JSON.stringify(await store.add({ id, png }), null, 2));
      return 0;
    }
    case 'crop': {
      const id = requireFlag(flags, 'id');
      const frameFile = requireFlag(flags, 'frame');
      const region = parseTemplateRegion(requireFlag(flags, 'region'));
      const framePng = new Uint8Array(await readFile(frameFile));
      io.out(JSON.stringify(await store.addCrop({ id, framePng, region }), null, 2));
      return 0;
    }
    case 'list':
      io.out(JSON.stringify(await store.list(), null, 2));
      return 0;
    case 'remove': {
      const id = requireFlag(flags, 'id');
      io.out(JSON.stringify(await store.remove(id), null, 2));
      return 0;
    }
    default:
      throw new UsageError('用法: lingyi template add|crop|list|remove ...');
  }
}

/** `lingyi settings …`：与 GUI 共用 `SettingsStore`，审计 who=cli。 */
async function commandSettings(
  positionals: string[],
  flags: Flags,
  root: string,
  io: CliIO,
  now: () => Date,
): Promise<number> {
  const store = new SettingsStore(root, { clock: { now: () => now().getTime() }, actor: 'cli' });
  const [action] = positionals;
  if (action === 'get') {
    if (positionals.length > 1) throw new UsageError('用法: lingyi settings get');
    io.out(JSON.stringify(await store.get(), null, 2));
    return 0;
  }
  if (action !== 'set') {
    throw new UsageError('用法: lingyi settings get | set [--model-profile <name>] ...');
  }

  const modelProfileName = optionalFlag(flags, 'model-profile');
  const maxSteps = positiveIntFlag(flags, 'max-steps');
  const maxDurationMs = positiveIntFlag(flags, 'max-duration-ms');
  const maxTokens = positiveIntFlag(flags, 'max-tokens');
  const rawLanguage = optionalFlag(flags, 'language');
  if (rawLanguage !== undefined && rawLanguage !== 'zh-CN') {
    throw new UsageError(`--language 只支持 zh-CN，收到 ${rawLanguage}`);
  }
  if (
    modelProfileName === undefined &&
    maxSteps === undefined &&
    maxDurationMs === undefined &&
    maxTokens === undefined &&
    rawLanguage === undefined
  ) {
    throw new UsageError(
      'settings set 至少需要一个字段：--model-profile / --max-steps / --max-duration-ms / --max-tokens / --language',
    );
  }

  const current = await store.get();
  const view = await store.set({
    ...(modelProfileName === undefined ? {} : { modelProfileName }),
    ...(maxSteps === undefined && maxDurationMs === undefined && maxTokens === undefined
      ? {}
      : {
          defaultBudget: {
            maxSteps: maxSteps ?? current.defaultBudget.maxSteps,
            maxDurationMs: maxDurationMs ?? current.defaultBudget.maxDurationMs,
            maxTokens: maxTokens ?? current.defaultBudget.maxTokens,
            ...(current.defaultBudget.maxCost === undefined
              ? {}
              : { maxCost: current.defaultBudget.maxCost }),
          },
        }),
    ...(rawLanguage === undefined ? {} : { language: 'zh-CN' as const }),
  });
  io.out(JSON.stringify(view, null, 2));
  return 0;
}

/* ---------------------------------------------------------------------- main */
export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const io: CliIO = deps.io ?? {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
  const cwd = process.cwd();
  const now = deps.now ?? (() => new Date());
  const createStore = deps.createStore ?? ((root: string) => new AssetStore(root));

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(error.message);
      io.err(USAGE);
      return 1;
    }
    throw error;
  }

  // `run` 的用法由 run.ts 自己维护；`--help` 原样委托，避免两份旗标清单漂移。
  if (parsed.flags.has('help') && parsed.command !== 'run' && parsed.command !== 'work') {
    io.out(USAGE);
    return 0;
  }

  try {
    const root = resolveRoot(parsed.flags, cwd);
    const store = createStore(root);
    switch (parsed.command) {
      case 'run': {
        const run = deps.run ?? defaultRun;
        if (parsed.flags.has('help')) return await run({ argv: ['--help'] });
        return await run({ argv: forwardRunArgv(parsed.rest, root) });
      }
      case 'work': {
        // Static import would load the model/host composition for every command
        // (compile, list, ...); like `run`, only this command needs it.
        const { commandWork } = await import('./work.js');
        return await commandWork({
          argv: parsed.flags.has('help') ? ['--help'] : parsed.rest,
          root,
        });
      }
      case 'record': {
        // 静态 import 会为每个命令（含 compile/list）加载 Maa 原生模块与设备端口；
        // record 是唯一需要真实设备 + 低级钩子的命令，所以按需加载。
        const { commandRecord } = await import('./composition-record.js');
        return await commandRecord({ flags: parsed.flags, root, io });
      }
      case 'compile':
        return await commandCompile(parsed.flags, store, now, io);
      case 'list':
        return await commandList(parsed.flags, store, io);
      case 'publish':
        return await commandPublish(parsed.positionals, store, io);
      case 'rollback':
        return await commandRollback(parsed.positionals, store, io);
      case 'review':
        return await commandReview(parsed.positionals, parsed.flags, store, now, io);
      case 'export':
        return await commandExport(parsed.positionals, parsed.flags, store, io);
      case 'import':
        return await commandImport(parsed.positionals, store, io);
      case 'template':
        return await commandTemplate(parsed.positionals, parsed.flags, root, io);
      case 'settings':
        return await commandSettings(parsed.positionals, parsed.flags, root, io, now);
      default:
        io.err(`未知命令: ${parsed.command}`);
        io.err(USAGE);
        return 1;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(error.message);
      return 1;
    }
    if (error instanceof LingyiError) {
      io.err(
        `${error.code}${error.detail === undefined ? '' : `/${error.detail}`}: ${error.message}`,
      );
      return 1;
    }
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** 可执行入口；`node dist/src/cli/index.js …`。 */
if (process.argv[1] !== undefined && /cli[\\/]index\.(?:js|ts)$/.test(process.argv[1])) {
  process.exitCode = await runCli(process.argv.slice(2));
}
