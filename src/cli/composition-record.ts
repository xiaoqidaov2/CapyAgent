import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { ensureBoundWindow } from '../app/bootstrap.js';
import { buildEnvFingerprint } from '../app/probe.js';
import type { DisplayHandleResolution, IntegrityLevel } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { EventSink } from '../core/loop/ports.js';
import { FileFrameStore } from '../core/trace/frame-store.js';
import { FileTraceSink } from '../core/trace/trace-sink.js';
import {
  createPowerShellHookLauncher,
  WindowsInputRecorder,
} from '../device/windows/input-recorder.js';
import { Win32Query } from '../device/windows/win32-query.js';
import { createCliPorts, gameProfileRefOf, readGameProfile } from './composition.js';

/**
 * `capyagent record` 的组合根（LY-03）。CLI 里唯一允许接真实设备端口的地方之一。
 *
 * 流程：读档案 → 绑定/启动窗口 → 被动钩子 → 人工操作 → Ctrl+Alt+F12 → Trace。
 * 本文件只做装配、参数校验与输出；录制语义全在 `device/windows/input-recorder.ts`。
 */

export type RecordIO = {
  out(line: string): void;
  err(line: string): void;
};

export type RecordCommandArgs = {
  readonly flags: ReadonlyMap<string, string>;
  /** `--root` / `$CAPYAGENT_DATA_ROOT` / cwd 解析出的数据根，`--data-root` 可覆盖。 */
  readonly root: string;
  readonly io: RecordIO;
  /** 覆盖钩子脚本路径；缺省 `<cwd>/resources/input-hook/hook.ps1`。 */
  readonly hookScript?: string;
};

const USAGE = `用法: capyagent record --executable <path> --game-profile <file> [options]

必填:
  --executable <path>      目标程序（窗口没开时用它启动）
  --game-profile <file>    游戏档案 JSON

选项:
  --data-root <dir>        数据根，默认 --root / $CAPYAGENT_DATA_ROOT / 当前目录
  --out <dir>              输出目录，默认 <data-root>/recordings/<traceId>
  --goal <text>            Trace 的目标描述，默认 "manual recording"
  --task-goal-type <text>  goal.taskGoalType，默认 reference
  --host-integrity <level> 宿主完整性级别声明（untrusted|low|medium|high|system），默认 medium
  --allow-injected         连注入事件一起录（自动化验收用；真人录制不要开）
  --hook <file>            覆盖钩子脚本路径

停止: 在目标窗口里操作，按 Ctrl+Alt+F12（或 Ctrl+C）结束录制。
`;

function readFlag(flags: ReadonlyMap<string, string>, name: string): string | undefined {
  const value = flags.get(name);
  return value === undefined || value === 'true' ? undefined : value;
}

function usage(io: RecordIO, message: string): number {
  io.err(message);
  io.err(USAGE);
  return 1;
}

const INTEGRITY_LEVELS: readonly IntegrityLevel[] = [
  'untrusted',
  'low',
  'medium',
  'high',
  'system',
];

const silentEvents: EventSink = { emit: () => undefined };

export async function commandRecord(args: RecordCommandArgs): Promise<number> {
  const { flags, io } = args;

  const executable = readFlag(flags, 'executable');
  if (executable === undefined) return usage(io, '缺少 --executable');
  const gameProfilePath = readFlag(flags, 'game-profile');
  if (gameProfilePath === undefined) return usage(io, '缺少 --game-profile');

  const rawIntegrity = readFlag(flags, 'host-integrity');
  if (rawIntegrity !== undefined && !INTEGRITY_LEVELS.includes(rawIntegrity as IntegrityLevel)) {
    return usage(io, `--host-integrity is not a known level: ${rawIntegrity}`);
  }
  const hostIntegrity = (rawIntegrity ?? 'medium') as IntegrityLevel;

  if (process.platform !== 'win32') {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      `passive recording needs Windows low-level hooks; this host is ${process.platform}`,
      { detail: 'input_hook_unavailable' },
    );
  }

  const dataRoot = path.resolve(readFlag(flags, 'data-root') ?? args.root);
  const outFlag = readFlag(flags, 'out');
  const goalText = readFlag(flags, 'goal') ?? 'manual recording';
  const taskGoalType = readFlag(flags, 'task-goal-type') ?? 'reference';
  const includeInjected = flags.get('allow-injected') === 'true';
  // 钩子脚本随仓库发布：`dist/src/cli/` 的上一级就是仓库根，因此不看 cwd。
  const hookScript =
    args.hookScript ??
    readFlag(flags, 'hook') ??
    process.env.CAPYAGENT_INPUT_HOOK ??
    fileURLToPath(new URL('../../../resources/input-hook/hook.ps1', import.meta.url));
  const displayHandleResolution: DisplayHandleResolution = 'matched';

  const profile = await readGameProfile(path.resolve(gameProfilePath));
  const gameProfileRef = gameProfileRefOf(profile);
  const clock = { now: (): number => Date.now() };

  const ports = await createCliPorts({
    dataRoot,
    allowRoots: [dataRoot],
    executable,
    model: {},
    events: silentEvents,
    clock,
    unattended: true,
    hostIntegrity,
    probeTargets: profile.probeTargets ?? [],
    gameProfileRef,
    // 录制不注入输入、不做识别：OCR 模型缺失也不该挡住录制。
    recognizer: 'none',
    skipModel: true,
  });

  const query = new Win32Query();
  let removeInterrupt: (() => void) | undefined;
  try {
    const bootstrap = await ensureBoundWindow({
      device: ports.ports.device,
      host: ports.ports.host,
      gameProfileRef,
      options: { executable },
      clock,
    });
    const binding = bootstrap.binding;
    io.out(`window      ${binding.title} (${binding.hwndHex}, pid ${binding.pid})`);
    io.out(
      `client      ${binding.clientArea.width}x${binding.clientArea.height} @ ${binding.dpi}dpi`,
    );
    io.out(`launched    ${bootstrap.launched ? 'yes' : 'no (already running)'}`);
    io.out(
      `rebound     ${bootstrap.rebound ? 'yes (the window changed geometry during startup)' : 'no'}`,
    );
    io.out(
      `readiness   ${
        bootstrap.readiness === null
          ? 'not needed (the window was already bound)'
          : `${bootstrap.readiness.status} elapsedMs=${bootstrap.readiness.elapsedMs} polls=${bootstrap.readiness.polls}`
      }`,
    );

    const facts = await query.query(binding.hwndHex);
    const gameIntegrity = facts?.integrity ?? null;
    if (gameIntegrity === null) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'cannot read the game process integrity level; the trace environment would be incomplete',
        { detail: 'integrity_unreadable' },
      );
    }

    const capabilities = ports.ports.device.capabilities();
    const recorder = new WindowsInputRecorder({
      dataRoot,
      ...(outFlag === undefined ? {} : { outDir: path.resolve(outFlag) }),
      binding,
      gameProfileRef,
      goal: { text: goalText, taskGoalType },
      envFor: ({ screenshotSpace, captureMode }) =>
        buildEnvFingerprint({
          binding,
          gameProfileRef,
          capabilities,
          environment: {
            hostIntegrity,
            gameIntegrity,
            displayHandleResolution,
            contentProtected: false,
          },
          screenshotSpace,
          captureMode,
          // 录制不发送输入，因此不声明输入方式已被接受。
          inputMode: 'unverified',
          recordedAt: new Date(clock.now()).toISOString(),
        }),
      // 绑定方法：设备端口的实现依赖 `this`，不能把方法裸传出去。
      device: {
        screenshot: (options) => ports.ports.device.screenshot(options),
        screenshotStable: (options) => ports.ports.device.screenshotStable(options),
      },
      openFrames: (dir) => new FileFrameStore(dir),
      openStepSink: (filePath) => FileTraceSink.open(filePath),
      launcher: createPowerShellHookLauncher({ scriptPath: hookScript }),
      ...(includeInjected ? { includeInjected: true } : {}),
      onStarted: (control) => {
        io.out('');
        io.out('录制中：切到目标窗口，按真实节奏操作。');
        io.out('停止：Ctrl+Alt+F12（或在本终端按 Ctrl+C）。');
        io.out('');
        const onInterrupt = (): void => {
          io.err('收到中断，正在停止录制…');
          void control.stop();
        };
        process.once('SIGINT', onInterrupt);
        removeInterrupt = (): void => {
          process.removeListener('SIGINT', onInterrupt);
        };
      },
    });

    const result = await recorder.record();
    io.out('result');
    io.out(`  trace       ${result.tracePath}`);
    io.out(`  steps       ${result.stepsPath}`);
    io.out(`  frames      ${result.frameRoot}`);
    io.out(`  events      ${result.events}`);
    io.out(
      `  actions     ${result.steps} (tap ${result.stats.taps}, key ${result.stats.keys}, wait ${result.stats.waits})`,
    );
    io.out(`  stop        ${result.stopReason}`);
    io.out(
      `  frames      ${result.frames.settled} settled, ${result.frames.unsettled} timed out before settling`,
    );
    io.out(`  goal        ${result.goalAssertions} pixel assertion(s)`);
    const skipped = [
      result.stats.ignoredInjected > 0 ? `injected ${result.stats.ignoredInjected}` : undefined,
      result.stats.ignoredDrags > 0 ? `drags ${result.stats.ignoredDrags}` : undefined,
      result.stats.ignoredPointer > 0 ? `pointer ${result.stats.ignoredPointer}` : undefined,
      result.stats.ignoredModifierOnly > 0
        ? `modifier-only ${result.stats.ignoredModifierOnly}`
        : undefined,
      result.stats.unsupportedChords > 0 ? `chords ${result.stats.unsupportedChords}` : undefined,
      result.stats.unmappedKeys.length > 0
        ? `unmapped keys ${result.stats.unmappedKeys.join(',')}`
        : undefined,
    ].filter((entry): entry is string => entry !== undefined);
    if (skipped.length > 0) io.out(`  skipped     ${skipped.join('; ')}`);

    io.out('');
    io.out('next');
    io.out(
      `  compile  capyagent compile --trace "${result.tracePath}" --out recorded --progress-fields screen`,
    );
    if (result.goalAssertion !== undefined) {
      io.out(
        `  replay   capyagent run --mode replay --trace-in "${result.tracePath}" --executable <path> ` +
          `--game-profile <file> --data-root "${dataRoot}" --goal "${goalText}" ` +
          `--goal-assertion '${JSON.stringify(result.goalAssertion)}' --host-integrity ${hostIntegrity}`,
      );
    }
    return 0;
  } finally {
    removeInterrupt?.();
    await query.close();
    await ports.close();
  }
}
