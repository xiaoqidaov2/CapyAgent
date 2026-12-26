import process from 'node:process';
import { pathToFileURL } from 'node:url';
import type { ProbeEnvironment } from '../app/probe.js';
import type { RunMode } from '../contracts/common.js';
import type { IntegrityLevel, WindowSummary } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { GameProfile } from '../contracts/game.js';
import type { Recognizer } from '../contracts/recognition.js';
import type { RunEvent } from '../contracts/run.js';
import { type Assertion, assertionSchema } from '../contracts/workflow.js';
import type { Clock, EventSink } from '../core/loop/ports.js';
import { FileCheckpointStore } from '../core/trace/checkpoint.js';
import {
  assertRecognitionReady,
  buildRunRequest,
  type CliPorts,
  createCliPorts,
  describeRecognition,
  gameProfileRefOf,
  preflightKeyHash,
  type RecognizerChoice,
  readGameProfile,
  runComposition,
} from './composition.js';

/**
 * CapyAgent CLI：唯一能把「一次运行」跑起来的入口。
 *
 * 命令：
 *   run --executable <path> --game-profile <file> --goal <text> --data-root <dir>
 *       --allow-root <dir> [--goal-assertion <json>]... [--dry-run] [options]
 *
 * `--dry-run` 只做预检：读档案、校验请求、读设备能力与窗口列表、列表模型、
 * 算探测缓存键；不启动、不绑定、不发输入。退出码 0 表示每一项都通过。
 *
 * 真实运行会先 `ensureBoundWindow`（必要时启动程序），再绑定、探测，最后跑
 * observe/decide/guard/act/verify/record/terminate 七步循环。运行事件逐条打印。
 */

const COMMANDS = ['run'] as const;

export type RunOptions = {
  readonly executable: string;
  readonly executableArgs?: readonly string[];
  readonly gameProfilePath: string;
  readonly goal: string;
  readonly taskGoalType: string;
  readonly dataRoot: string;
  readonly allowRoots: readonly string[];
  readonly goalAssertions: readonly Assertion[];
  readonly dryRun: boolean;
  readonly mode: RunMode;
  readonly traceIn?: string;
  readonly traceOut?: string;
  readonly modelId: string;
  readonly baseUrl?: string;
  readonly apiKeyFile?: string;
  readonly hostIntegrity?: IntegrityLevel;
  readonly unattended: boolean;
  readonly progressFields: readonly string[];
  readonly modelTimeoutMs: number;
  readonly settleMs: number;
  /** 冷启动就绪门预算；缺省 30 000，0 关闭。 */
  readonly readinessTimeoutMs?: number;
  readonly recognizer: RecognizerChoice;
  readonly foreground: boolean;
  /** 从该 runId 的 checkpoint 重建运行（Issue #40）。 */
  readonly resumeRunId?: string;
};

const USAGE = `usage: capyagent run --executable <path> --game-profile <file> --goal <text> \\
                      --data-root <dir> [--allow-root <dir>]... \\
                      [--goal-assertion <json>]... [options]

required
  --executable <path>       game executable (also added to the launch allow list)
  --exe-arg <arg>           one argument passed to the executable (repeatable)
  --game-profile <file>     validated GameProfile JSON (docs/g0-evidence/game-profile.json)
  --goal <text>             what this run should achieve
  --data-root <dir>         frames, traces and checkpoints live under this folder

goal
  --goal-assertion <json>   one goal assertion (repeatable; at least one required)
  --task-goal-type <text>   goal.taskGoalType (default: custom)

model (OpenAI-compatible endpoint)
  --model <auto|id>         model id (default: auto)
  --base-url <url>          endpoint base URL
  --api-key-file <file>     read the API key from a file

run
  --mode <explore|record|replay>
                            decision source (default: explore)
  --trace-in <file>         action journal for record/replay (Trace JSONL or Trace JSON)
  --trace-out <file>        write this run's Trace here (default under --data-root)
  --dry-run                 preflight only: no launch, no bind, no input
  --host-integrity <level>  untrusted|low|medium|high|system (required for a real run)
  --unattended              deny irreversible/dangerous actions instead of asking
  --allow-root <dir>        host action root (repeatable; default: --data-root)
  --progress-field <name>   ledger field that proves progress (repeatable)
  --model-timeout-ms <n>    one model call timeout (default 30000)
  --settle-ms <n>           wait after an input before the verification frame
  --readiness-timeout-ms <n>
                            cold-start readiness budget (default 30000; 0 disables)
  --recognizer <maa|none>   recognition engine (default: maa)
  --foreground              allow foreground input for this run
  --resume <runId>          rebuild that run from its newest checkpoint
                            (explore; needs the same goal/assertions and data root, with usage from the checkpoint)
`;

class UsageError extends Error {}

function takeValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`${flag} needs a value`);
  }
  return value;
}

/** 原样取值：`--exe-arg --rendering-driver` 这种以 `--` 开头的参数也要能传。 */
function takeRawValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined) throw new UsageError(`${flag} needs a value`);
  return value;
}

function positiveInt(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new UsageError(`${flag} must be a positive integer, got ${raw}`);
  }
  return value;
}

const INTEGRITY_LEVELS = ['untrusted', 'low', 'medium', 'high', 'system'] as const;

function integrityLevel(raw: string): IntegrityLevel {
  const match = INTEGRITY_LEVELS.find((level) => level === raw);
  if (match === undefined) {
    throw new UsageError(`--host-integrity must be one of ${INTEGRITY_LEVELS.join('|')}`);
  }
  return match;
}

function parseAssertion(raw: string): Assertion {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`--goal-assertion is not JSON: ${String(error)}`);
  }
  const parsed = assertionSchema.safeParse(value);
  if (!parsed.success) {
    throw new UsageError(
      `--goal-assertion does not match the assertion contract: ${parsed.error.issues
        .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

export function parseArgs(argv: readonly string[]): RunOptions {
  const command = argv[0];
  if (command === '--help' || command === '-h') throw new UsageError('help');
  if (command === undefined) throw new UsageError('missing command');
  if (!(COMMANDS as readonly string[]).includes(command)) {
    throw new UsageError(`unknown command: ${command}`);
  }

  const goalAssertions: Assertion[] = [];
  const allowRoots: string[] = [];
  const progressFields: string[] = [];
  const executableArgs: string[] = [];
  let executable: string | undefined;
  let gameProfilePath: string | undefined;
  let goal: string | undefined;
  let dataRoot: string | undefined;
  let modelId = 'auto';
  let baseUrl: string | undefined;
  let apiKeyFile: string | undefined;
  let hostIntegrity: IntegrityLevel | undefined;
  let taskGoalType = 'custom';
  let dryRun = false;
  let mode: RunMode = 'explore';
  let traceIn: string | undefined;
  let traceOut: string | undefined;
  let unattended = false;
  let recognizer: RecognizerChoice = 'maa';
  let foreground = false;
  let modelTimeoutMs = 30_000;
  let settleMs = 0;
  let readinessTimeoutMs: number | undefined;
  let resumeRunId: string | undefined;

  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case '--executable':
        executable = takeValue(argv, ++index, '--executable');
        break;
      case '--exe-arg':
        executableArgs.push(takeRawValue(argv, ++index, '--exe-arg'));
        break;
      case '--game-profile':
        gameProfilePath = takeValue(argv, ++index, '--game-profile');
        break;
      case '--goal':
        goal = takeValue(argv, ++index, '--goal');
        break;
      case '--task-goal-type':
        taskGoalType = takeValue(argv, ++index, '--task-goal-type');
        break;
      case '--data-root':
        dataRoot = takeValue(argv, ++index, '--data-root');
        break;
      case '--allow-root':
        allowRoots.push(takeValue(argv, ++index, '--allow-root'));
        break;
      case '--goal-assertion':
        goalAssertions.push(parseAssertion(takeValue(argv, ++index, '--goal-assertion')));
        break;
      case '--progress-field':
        progressFields.push(takeValue(argv, ++index, '--progress-field'));
        break;
      case '--model':
        modelId = takeValue(argv, ++index, '--model');
        break;
      case '--base-url':
        baseUrl = takeValue(argv, ++index, '--base-url');
        break;
      case '--api-key-file':
        apiKeyFile = takeValue(argv, ++index, '--api-key-file');
        break;
      case '--host-integrity':
        hostIntegrity = integrityLevel(takeValue(argv, ++index, '--host-integrity'));
        break;
      case '--model-timeout-ms':
        modelTimeoutMs = positiveInt(
          takeValue(argv, ++index, '--model-timeout-ms'),
          '--model-timeout-ms',
        );
        break;
      case '--settle-ms': {
        const raw = takeValue(argv, ++index, '--settle-ms');
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0) {
          throw new UsageError(`--settle-ms must be a non-negative integer, got ${raw}`);
        }
        settleMs = value;
        break;
      }
      case '--readiness-timeout-ms': {
        const raw = takeValue(argv, ++index, '--readiness-timeout-ms');
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0) {
          throw new UsageError(`--readiness-timeout-ms must be a non-negative integer, got ${raw}`);
        }
        readinessTimeoutMs = value;
        break;
      }
      case '--recognizer': {
        const value = takeValue(argv, ++index, '--recognizer');
        if (value !== 'maa' && value !== 'none') {
          throw new UsageError('--recognizer must be maa or none');
        }
        recognizer = value;
        break;
      }
      case '--mode': {
        const value = takeValue(argv, ++index, '--mode');
        if (value !== 'explore' && value !== 'record' && value !== 'replay') {
          throw new UsageError('--mode must be explore, record or replay');
        }
        mode = value;
        break;
      }
      case '--trace-in':
        traceIn = takeValue(argv, ++index, '--trace-in');
        break;
      case '--trace-out':
        traceOut = takeValue(argv, ++index, '--trace-out');
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--unattended':
        unattended = true;
        break;
      case '--foreground':
        foreground = true;
        break;
      case '--resume':
        resumeRunId = takeValue(argv, ++index, '--resume');
        break;
      case '--help':
      case '-h':
        throw new UsageError('help');
      default:
        throw new UsageError(`unknown option: ${flag ?? ''}`);
    }
  }

  if (executable === undefined) throw new UsageError('--executable is required');
  if (gameProfilePath === undefined) throw new UsageError('--game-profile is required');
  if (goal === undefined) throw new UsageError('--goal is required');
  if (dataRoot === undefined) throw new UsageError('--data-root is required');
  if (goalAssertions.length === 0) {
    throw new UsageError('at least one --goal-assertion is required (a run needs a goal check)');
  }
  if (mode !== 'explore' && traceIn === undefined && resumeRunId === undefined) {
    throw new UsageError(`--mode ${mode} needs --trace-in: the action journal to replay`);
  }
  if (!dryRun && hostIntegrity === undefined) {
    throw new UsageError(
      '--host-integrity is required for a real run: the device port cannot read the host ' +
        'process integrity level (untrusted|low|medium|high|system)',
    );
  }

  return {
    executable,
    ...(executableArgs.length === 0 ? {} : { executableArgs }),
    gameProfilePath,
    goal,
    taskGoalType,
    dataRoot,
    allowRoots: allowRoots.length > 0 ? allowRoots : [dataRoot],
    goalAssertions,
    dryRun,
    mode,
    ...(traceIn === undefined ? {} : { traceIn }),
    ...(traceOut === undefined ? {} : { traceOut }),
    modelId,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiKeyFile === undefined ? {} : { apiKeyFile }),
    ...(hostIntegrity === undefined ? {} : { hostIntegrity }),
    unattended,
    progressFields,
    modelTimeoutMs,
    settleMs,
    ...(readinessTimeoutMs === undefined ? {} : { readinessTimeoutMs }),
    recognizer,
    foreground,
    ...(resumeRunId === undefined ? {} : { resumeRunId }),
  };
}

/* ------------------------------------------------------------------ printing */

function line(label: string, value: string): void {
  console.log(`  ${label.padEnd(22)} ${value}`);
}

export function describeEvent(event: RunEvent): string {
  switch (event.type) {
    case 'run.started':
      return `mode=${event.mode}`;
    case 'workspace.ready':
      return `root=${event.root} allowedRoots=${event.allowedRoots.join('|')}`;
    case 'run.state':
      return `${event.from} -> ${event.to}${event.reason === undefined ? '' : ` (${event.reason})`}`;
    case 'probe.completed': {
      const recovery =
        event.recovery === undefined
          ? ''
          : ` recovery=${event.recovery.strategy}:${event.recovery.recovered ? 'recovered' : 'not_recovered'}`;
      return `input=${event.inputMode} capture=${event.captureMode} cacheHit=${String(event.cacheHit)}${recovery}`;
    }
    case 'window.readiness':
      return `phase=${event.phase} elapsedMs=${event.elapsedMs} polls=${event.polls} budget=${event.timeoutMs}`;
    case 'observe.completed': {
      const results =
        event.assertions.length === 0
          ? 'none'
          : event.assertions
              .map(
                (item) =>
                  `${item.kind}:${item.passed ? 'passed' : 'failed'}${
                    item.confidence === undefined ? '' : `@${item.confidence.toFixed(2)}`
                  }`,
              )
              .join(',');
      return `assertions=${results} ledgerDiff=${event.ledgerDiff.length}`;
    }
    case 'context.assembled':
      return `tokens=${event.totalTokens} compressed=${String(event.compressed)}`;
    case 'model.called':
      return `call=${event.callId} usage=${event.usage.inputTokens ?? '?'}/${event.usage.outputTokens ?? '?'}`;
    case 'decision.ready':
      return `source=${event.source} action=${event.action.kind}`;
    case 'guard.rejected':
      return `check=${event.check} code=${event.code}${event.detail === undefined ? '' : ` detail=${event.detail}`}`;
    case 'authorization.required':
      return `sideEffect=${event.sideEffect}`;
    case 'action.dispatched':
      return `input=${event.inputMode} sideEffect=${event.sideEffect} dispatchMs=${event.dispatchMs}`;
    case 'verify.completed':
      return `passed=${String(event.passed)} attempt=${event.attempt}`;
    case 'no_progress.detected':
      return `steps=${event.windowStepCount} repeated=${event.repeatedActionCount}`;
    case 'side_effect.interrupted':
      return `boundary=${event.boundary} status=${event.pendingSideEffect?.status ?? 'no_pending_effect'}`;
    case 'checkpoint.written':
      return `seq=${event.seq}`;
    case 'budget.updated':
      return `steps=${event.stepsUsed} tokens=${event.tokensUsed} durationMs=${event.durationMs}`;
    case 'run.ended':
      return `terminal=${event.terminal}${event.reason === undefined ? '' : ` reason=${event.reason}`}${event.errorCode === undefined ? '' : ` code=${event.errorCode}`}`;
    case 'worker.updated':
      return `worker=${event.worker.agentId} role=${event.worker.role} status=${event.worker.status}`;
  }
}

export function eventPrinter(): EventSink & { count: number } {
  const sink = {
    count: 0,
    emit(event: RunEvent): void {
      sink.count += 1;
      console.log(
        `[${String(event.state).padEnd(14)}] ${event.type.padEnd(24)} ${describeEvent(event)}`,
      );
    },
  };
  return sink;
}

const clock: Clock = { now: () => Date.now() };

/**
 * 真实识别的诊断出口：观察层每次整帧 OCR 都打印命中数、候选数与可产锚点的数量。
 * 只包装识别端口，不改变结果；断言求值同样经过它，所以 `observe.completed`
 * 与这里的两组证据来自同一次真实调用。
 */
function withRecognitionLog(inner: Recognizer): Recognizer {
  return {
    async recognize(request, image, signal) {
      const result = await inner.recognize(request, image, signal);
      if (result.kind === 'ocr') {
        const candidates = result.candidates ?? [];
        const anchors = candidates.filter((candidate) => candidate.box !== undefined).length;
        const text = result.text === undefined ? '' : ` text=${JSON.stringify(result.text)}`;
        console.log(
          `[recognize] ocr hit=${String(result.hit)} candidates=${candidates.length} ` +
            `anchors=${anchors}${text}`,
        );
      }
      return result;
    },
  };
}

/* ------------------------------------------------------------------ dry run */

function printGameProfile(profile: GameProfile): void {
  console.log('game profile');
  line('id', profile.id);
  line('version', profile.version);
  line('contentHash', profile.contentHash);
  line('exe', profile.exeIdentity.pathStem);
  line('windowClass', profile.windowClass ?? '(not declared)');
  line('windowMode', profile.windowMode.join('|'));
  line(
    'referenceClientArea',
    `${profile.referenceClientArea.width}x${profile.referenceClientArea.height} @${profile.dpi}dpi`,
  );
  line(
    'screenshotSpace',
    profile.screenshotSpace === undefined
      ? '(not declared)'
      : `${profile.screenshotSpace.width}x${profile.screenshotSpace.height}`,
  );
  line('probeTargets', String(profile.probeTargets?.length ?? 0));
  line('dangerousElements', String(profile.dangerousElements?.length ?? 0));
}

/** 在窗口列表里挑出档案对应的窗口；只看进程名与类名，不猜。 */
function findWindow(
  windows: readonly WindowSummary[],
  profile: GameProfile,
): WindowSummary | undefined {
  const processName = profile.exeIdentity.pathStem.toLowerCase();
  return windows.find(
    (summary) =>
      summary.processName.toLowerCase() === processName &&
      (profile.windowClass === undefined || summary.className === profile.windowClass),
  );
}

async function dryRun(options: RunOptions): Promise<number> {
  const problems: string[] = [];
  const profile = await readGameProfile(options.gameProfilePath);
  printGameProfile(profile);

  console.log('\nrequest');
  line('mode', options.mode);
  line('goal', options.goal);
  line('taskGoalType', options.taskGoalType);
  line('goalAssertions', String(options.goalAssertions.length));
  line('traceIn', options.traceIn ?? '(none)');
  line('traceOut', options.traceOut ?? `${options.dataRoot}/traces/<runId>/trace.jsonl`);
  line('windowBindingId', '(filled from the binding at run time)');

  console.log('\nstores');
  line('dataRoot', options.dataRoot);
  line('frames', `${options.dataRoot}/frames`);
  line('traces', `${options.dataRoot}/traces/<runId>/trace.jsonl`);
  line('checkpoints', `${options.dataRoot}/checkpoints/<runId>`);
  line('allowRoots', options.allowRoots.join(', '));

  let ports: CliPorts | undefined;
  try {
    ports = await createCliPorts({
      dataRoot: options.dataRoot,
      allowRoots: options.allowRoots,
      executable: options.executable,
      model: {
        ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
        ...(options.apiKeyFile === undefined ? {} : { apiKeyFile: options.apiKeyFile }),
        modelId: options.modelId,
      },
      events: { emit: () => undefined },
      clock,
      unattended: options.unattended,
      hostIntegrity: options.hostIntegrity ?? 'medium',
      probeTargets: profile.probeTargets ?? [],
      gameProfileRef: gameProfileRefOf(profile),
      recognizer: options.recognizer,
      ...(options.mode === 'explore' ? {} : { skipModel: true }),
      foreground: options.foreground,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log('\nports');
    line('state', `FAILED — ${message}`);
    problems.push(`ports: ${message}`);
  }

  if (ports !== undefined) {
    const capabilities = ports.ports.device.capabilities();
    console.log('\ndevice');
    if (capabilities.platform === 'windows') {
      line(
        'maaFramework',
        `${capabilities.maaFrameworkVersion.major}.${capabilities.maaFrameworkVersion.minor}.${capabilities.maaFrameworkVersion.patch}`,
      );
      line('piVersion', capabilities.piVersion);
    } else line('backend', capabilities.backend);
    line('binding', `${capabilities.binding.package}@${capabilities.binding.version}`);
    if (capabilities.platform === 'windows') line('windowsBuild', capabilities.windowsBuild);
    line('captureModes', capabilities.captureModes.join('|'));
    line('inputModes', capabilities.inputModes.join('|'));

    let window: WindowSummary | undefined;
    try {
      const windows = await ports.ports.device.listWindows({
        gameProfileRef: gameProfileRefOf(profile),
        processName: profile.exeIdentity.pathStem,
        ...(profile.windowClass === undefined ? {} : { className: profile.windowClass }),
        includeMinimized: true,
      });
      window = findWindow(windows, profile);
      console.log('\nwindow');
      if (window === undefined) {
        line('state', 'not running (a real run would launch it)');
      } else {
        line('hwnd', window.hwndHex);
        line('pid', String(window.pid));
        line('className', window.className);
        line('clientArea', `${window.clientArea.width}x${window.clientArea.height}`);
        line('dpi', String(window.dpi));
      }
    } catch (error) {
      console.log('\nwindow');
      line('state', `not running (${error instanceof Error ? error.message : String(error)})`);
    }

    console.log('\nprobe');
    line('hostIntegrity', options.hostIntegrity ?? '(not declared; required for a real run)');
    line('gameIntegrity', '(read from the game process at run time)');
    line('cache', 'in-memory; every process starts cold');
    line('displayHandleResolution', 'matched (declared by the composition root)');
    line('contentProtected', 'false (declared by the composition root)');
    if (window === undefined) {
      line('cacheKeyHash', '(needs a bound window: monitor, client area, dpi)');
    } else if (options.hostIntegrity === undefined) {
      line('cacheKeyHash', '(needs --host-integrity)');
    } else {
      // 只读预检：不绑定，用窗口摘要 + 档案凑出键所需的全部字段，键里没有 bindingId。
      const environment: ProbeEnvironment = {
        hostIntegrity: options.hostIntegrity,
        gameIntegrity: options.hostIntegrity,
        displayHandleResolution: 'matched',
        contentProtected: false,
      };
      try {
        const hash = preflightKeyHash({
          binding: {
            bindingId: 'preflight',
            hwndHex: window.hwndHex,
            pid: window.pid,
            title: window.title,
            className: window.className,
            processName: window.processName,
            clientArea: window.clientArea,
            dpi: window.dpi,
            windowMode: profile.windowMode[0] ?? 'windowed',
            minimized: window.minimized,
            boundAt: new Date(clock.now()).toISOString(),
          },
          gameProfileRef: gameProfileRefOf(profile),
          capabilities,
          environment,
        });
        line('cacheKeyHash', `${hash} (preflight: windowMode and integrity not measured)`);
      } catch (error) {
        problems.push(`probe cache key: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    console.log('\nmodel');
    line('modelId', ports.model.modelId);
    line('imageInput', String(ports.model.imageInput));
    line('contextWindowTokens', String(ports.model.contextWindowTokens));
    line('offered', ports.model.offered.join(', ') || '(none)');

    console.log('\nrecognizer');
    for (const entry of describeRecognition(ports.recognition)) line(entry.label, entry.value);

    await ports.close();
  }

  console.log('\nvalidation');
  if (ports === undefined) {
    line('request', 'not validated: the model port did not build');
  } else {
    const request = buildRunRequest(
      {
        dataRoot: options.dataRoot,
        allowRoots: options.allowRoots,
        gameProfileRef: gameProfileRefOf(profile),
        goal: { text: options.goal, taskGoalType: options.taskGoalType },
        goalAssertions: options.goalAssertions,
        progressFields: options.progressFields,
        modelProfileId: ports.ports.model.profile.id,
      },
      'dry-run',
    );
    line(
      'request',
      `valid (mode=${request.mode}, assertions=${request.goalAssertions?.length ?? 0}, modelProfile=${request.modelProfileId ?? '?'})`,
    );
  }
  line('gameProfile', 'valid (schemaVersion 1)');

  if (problems.length > 0) {
    console.log('\ndry-run FAILED');
    for (const problem of problems) console.log(`  - ${problem}`);
    return 1;
  }
  console.log('\ndry-run OK (nothing launched, bound or clicked)');
  return 0;
}

/* ---------------------------------------------------------------- real run */

/** 恢复前先读 checkpoint：缺文件/不支持的 mode 在启动游戏之前就失败。 */
async function readResumeCheckpoint(options: RunOptions) {
  if (options.resumeRunId === undefined) return undefined;
  const checkpoint = await new FileCheckpointStore(options.dataRoot).read(options.resumeRunId);
  if (checkpoint === null) {
    throw new CapyAgentError(
      ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
      `run ${options.resumeRunId} has no checkpoint under ${options.dataRoot}`,
    );
  }
  if (checkpoint.mode === 'rerun') {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'rerun checkpoints resume through the GUI workflow replay, not the CLI run command',
    );
  }
  return checkpoint;
}

async function realRun(options: RunOptions): Promise<number> {
  const profile = await readGameProfile(options.gameProfilePath);
  const checkpoint = await readResumeCheckpoint(options);
  const mode = checkpoint?.mode ?? options.mode;
  if (mode !== 'explore' && options.traceIn === undefined) {
    throw new CapyAgentError(
      ERROR.TRACE_INSUFFICIENT,
      `${mode} mode needs --trace-in: the action journal to replay`,
    );
  }
  const printer = eventPrinter();
  const controller = new AbortController();

  const ports = await createCliPorts({
    dataRoot: options.dataRoot,
    allowRoots: options.allowRoots,
    executable: options.executable,
    model: {
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.apiKeyFile === undefined ? {} : { apiKeyFile: options.apiKeyFile }),
      modelId: options.modelId,
    },
    events: printer,
    clock,
    unattended: options.unattended,
    hostIntegrity: options.hostIntegrity ?? 'medium',
    probeTargets: profile.probeTargets ?? [],
    gameProfileRef: gameProfileRefOf(profile),
    recognizer: options.recognizer,
    ...(mode === 'explore' ? {} : { skipModel: true }),
    foreground: options.foreground,
    ...(options.unattended
      ? {}
      : {
          confirm: async (): Promise<boolean> => {
            // 没有交互式确认通道时按拒绝处理（PRD §8.2）；CLI 是值守启动，但不假装有人回答。
            console.log('authorization requested; no interactive channel in the CLI, refusing');
            return false;
          },
        }),
  });

  process.once('SIGINT', () => {
    console.log('\ninterrupt: cancelling the run');
    ports.ports.device.cancel('user_stop');
    controller.abort();
  });

  try {
    // 真实运行默认 maa：OCR 模型缺失时立刻失败，绝不静默退回 none。
    assertRecognitionReady(ports.recognition);
    const outcome = await runComposition({
      config: {
        dataRoot: options.dataRoot,
        allowRoots: options.allowRoots,
        gameProfileRef: gameProfileRefOf(profile),
        goal: { text: options.goal, taskGoalType: options.taskGoalType },
        goalAssertions: options.goalAssertions,
        progressFields: options.progressFields,
        mode,
        ...(checkpoint === undefined ? {} : { runId: checkpoint.runId, resume: true }),
        ...(options.traceIn === undefined ? {} : { traceIn: options.traceIn }),
        ...(options.traceOut === undefined ? {} : { traceOut: options.traceOut }),
        ...(mode === 'explore' ? { modelProfileId: ports.ports.model.profile.id } : {}),
        modelTimeoutMs: options.modelTimeoutMs,
        settleMs: options.settleMs,
        ...(options.foreground
          ? {
              foregroundConsent: {
                grantedAt: new Date(clock.now()).toISOString(),
                scope: 'cli-run',
              },
            }
          : {}),
        onObservationFailure: (failure) => {
          console.error(`[observe] recognition failed: ${failure.message}`);
        },
      },
      ports: {
        ...ports.ports,
        recognizer: withRecognitionLog(ports.ports.recognizer),
      },
      launch: {
        executable: options.executable,
        ...(options.executableArgs === undefined ? {} : { args: options.executableArgs }),
        ...(options.readinessTimeoutMs === undefined
          ? {}
          : { readinessTimeoutMs: options.readinessTimeoutMs }),
      },
      signal: controller.signal,
    });

    console.log('\nresult');
    line('runId', outcome.result.runId);
    line('terminal', outcome.result.terminal);
    line('reason', outcome.result.reason ?? '(none)');
    line('errorCode', outcome.result.errorCode ?? '(none)');
    line('steps', String(outcome.result.steps));
    line('modelCalls', String(outcome.result.modelCalls));
    line('launched', String(outcome.launched));
    line(
      'readiness',
      outcome.readiness === null
        ? '(not needed: the window was already bound)'
        : `${outcome.readiness.status} elapsedMs=${outcome.readiness.elapsedMs} polls=${outcome.readiness.polls} budget=${outcome.readiness.timeoutMs} comparisons=${outcome.readiness.comparisons} changes=${outcome.readiness.changes} captureErrors=${outcome.readiness.captureErrors}${outcome.readiness.lastCaptureError === undefined ? '' : ` lastError=${JSON.stringify(outcome.readiness.lastCaptureError)}`}`,
    );
    line(
      'binding',
      `${outcome.binding.bindingId} pid=${outcome.binding.pid} rebound=${String(outcome.rebound)}`,
    );
    line('trace', outcome.tracePath);
    line('checkpoints', outcome.checkpointRoot);
    line('frames', outcome.frameRoot);
    line('events', String(printer.count));
    line('skill', outcome.skill.selectedSkillId ?? '(none)');
    line('skillSections', outcome.skill.sectionIds.join(', ') || '(none)');
    line('skillAudit', outcome.skill.auditPath);
    line('resumedFrom', String(outcome.resumedFrom ?? '(not a resume)'));

    return outcome.result.terminal === 'Done' ? 0 : 1;
  } finally {
    await ports.close();
  }
}

/* -------------------------------------------------------------------- entry */

export async function main(argv: readonly string[]): Promise<number> {
  let options: RunOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      if (error.message === 'help') {
        console.log(USAGE);
        return 0;
      }
      console.error(`[capyagent] ${error.message}\n`);
      console.error(USAGE);
      return 2;
    }
    throw error;
  }

  try {
    return options.dryRun ? await dryRun(options) : await realRun(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      error instanceof CapyAgentError
        ? `[capyagent] ${message} (${error.code})`
        : `[capyagent] ${message}`,
    );
    return 1;
  }
}

/**
 * `run` 子命令的实现（从 #25 的 CLI 入口搬来）。
 *
 * 直接执行 `node dist/src/cli/run.js` 仍然可用（便于单独调试 `run`），
 * 但正式入口是 `src/cli/index.ts` 的七命令分发。
 */
const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      // 模型层在成功调用后不会清掉自己的超时定时器（不在本任务范围），入口把退出时机
      // 握在自己手里：先留一个冲刷窗口给 stdout/stderr，再退出。
      process.exitCode = code;
      setTimeout(() => {
        process.exit(code);
      }, 100);
    })
    .catch((error: unknown) => {
      console.error(`[capyagent] ${error instanceof Error ? error.message : String(error)}`);
      setTimeout(() => {
        process.exit(1);
      }, 100);
    });
}
