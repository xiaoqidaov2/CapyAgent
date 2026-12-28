import { ConfigAuthority } from '../app/config-authority.js';
import type { ClientArea, LinuxEnvFingerprint, WindowSummary } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { MemoryProbeCacheStore } from '../core/probe/cache.js';
import { forbiddenModel, RERUN_TASK_GOAL_TYPE } from '../core/workflow/runner.js';
import { createLinuxHost } from '../device/linux/host.js';
import {
  type CompositionPorts,
  type RunConfig,
  runComposition,
  runWorkflowReplayComposition,
} from './composition.js';
import { createChatDesktop } from './composition-desktop.js';
import type { OperationsExecute, OperationsExecution } from './operations-replay.js';
import { createChatAuthorization } from './permissions.js';

const clock = { now: Date.now };
const profileId = 'linux-replay';

function sameSize(a: ClientArea, b: ClientArea): boolean {
  return a.width === b.width && a.height === b.height;
}

function sameWindow(a: WindowSummary, b: WindowSummary): boolean {
  return (
    a.hwndHex === b.hwndHex &&
    a.pid === b.pid &&
    a.processName === b.processName &&
    a.className === b.className &&
    a.dpi === b.dpi &&
    sameSize(a.clientArea, b.clientArea)
  );
}

function assertWindow(found: WindowSummary, current: WindowSummary): void {
  if (!sameWindow(found, current)) {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      '复演目标的窗口身份或客户区已变化；不发送输入',
    );
  }
}

function assertGeometry(request: OperationsExecution, actual: LinuxEnvFingerprint): void {
  if (request.kind === 'trace') {
    const recorded = request.trace.env;
    if (
      actual.windowClass !== recorded.windowClass ||
      actual.windowMode !== recorded.windowMode ||
      actual.dpi !== recorded.dpi ||
      !sameSize(actual.clientArea, recorded.clientArea) ||
      !sameSize(actual.screenshotSpace, recorded.screenshotSpace)
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
        '窗口类名、模式、DPI、客户区或截帧像素与录制不同；不发送输入',
      );
    }
    return;
  }

  const compatibility = request.workflow.compatibility;
  const {
    referenceClientArea: reference,
    resolutionRange: range,
    screenshotSpace: referencePixels,
  } = compatibility;
  const { clientArea: client, screenshotSpace: pixels } = actual;
  const [aspectWidth = 0, aspectHeight = 0] = compatibility.aspectRatio.split(':').map(Number);
  const sizeFits =
    range === undefined
      ? sameSize(client, reference)
      : client.width >= range.minWidth &&
        client.width <= range.maxWidth &&
        client.height >= range.minHeight &&
        client.height <= range.maxHeight;
  if (
    !compatibility.windowMode.includes(actual.windowMode) ||
    compatibility.dpi !== actual.dpi ||
    !sizeFits ||
    aspectWidth <= 0 ||
    aspectHeight <= 0 ||
    client.width * aspectHeight !== client.height * aspectWidth ||
    !sameSize(client, pixels) ||
    !sameSize(reference, referencePixels)
  ) {
    throw new CapyAgentError(
      ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
      '当前 X11 窗口的模式、DPI、分辨率、宽高比或截帧映射不符合 Workflow；不发送输入',
    );
  }
}

/** Deterministic replay: the existing loop owns assertions, exact authorization and input. */
export const executeOperation: OperationsExecute = async (ctx, request) => {
  // Replay is bound to Linux X11 window identity/geometry (see assertGeometry
  // and the workflow compatibility check below); there is no Windows variant
  // of this path, so refuse readably instead of failing inside LinuxHost.
  if (process.platform !== 'linux') {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      `Linux X11 复演只支持 Linux，当前平台是 ${process.platform}；不发送输入`,
      { detail: 'linux_replay_unsupported' },
    );
  }
  const { target, runId } = request;
  const interactive = ctx.interactive && !(request.kind === 'workflow' && request.unattended);
  const context = interactive ? ctx : { ...ctx, interactive: false, confirm: async () => false };
  const { dataRoot, sessionId, signal, workspaceRoot } = context;
  const gameProfileRef =
    request.kind === 'trace'
      ? request.trace.gameProfileRef
      : request.workflow.compatibility.gameProfileRef;
  signal.throwIfAborted();

  if (request.kind === 'workflow') {
    const compatibility = request.workflow.compatibility;
    if (compatibility.platform !== 'linux' || compatibility.targetExecutable !== target) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'Workflow 不是这个 Linux X11 目标的已发布版本',
      );
    }
    if (compatibility.gameVersionRange !== undefined) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'Linux 复演无法核实 Workflow 声明的游戏版本范围；不发送输入',
      );
    }
  }

  const authority = new ConfigAuthority(dataRoot, { clock });
  const view = await authority.read();
  const settings = await authority.snapshot(view.rev);
  const allowedRoots = [workspaceRoot];
  const authorization = await createChatAuthorization(context, settings, clock, { allowedRoots });
  const host = createLinuxHost({ workspaceRoot, allowedRoots, allowedExecutables: [] });
  const desktop = createChatDesktop(context, runId, host);
  try {
    const found = await desktop.findExisting(target, signal);
    const pinned = await desktop.device.describe(found.hwndHex, signal);
    assertWindow(found, pinned.summary);
    if (pinned.executablePath !== target) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        '复演目标程序的身份已变更；不发送输入',
      );
    }
    const ports: CompositionPorts = {
      existingWindow: found,
      coordinator: desktop.options.coordinator,
      keyOf: desktop.keyOf,
      device: desktop.device,
      recognizer: desktop.recognizer,
      resolveVisualAnchor: desktop.options.resolveVisualAnchor,
      host,
      model: forbiddenModel(profileId),
      authorization,
      probeCache: new MemoryProbeCacheStore(),
      clock,
      events: {
        emit(event) {
          if (event.type === 'decision.ready') context.print(`复演步骤：${event.action.kind}`);
          if (event.type === 'verify.completed')
            context.print(event.passed ? '断言通过。' : '断言未通过。');
        },
      },
      async createProbe(binding) {
        return {
          async run({ signal: probeSignal }) {
            assertWindow(found, binding);
            const current = await desktop.device.describe(binding.hwndHex, probeSignal);
            assertWindow(found, current.summary);
            if (
              binding.processStartedAt !== pinned.processStartedAt ||
              current.executablePath !== target ||
              current.nativeIdentity.some((part, index) => part !== pinned.nativeIdentity[index])
            ) {
              throw new CapyAgentError(
                ERROR.DEVICE_BINDING_MISMATCH,
                '复演窗口的进程、程序或几何身份已变更；不发送输入',
              );
            }
            const probe = await desktop.options.probeFor({
              device: desktop.device,
              binding,
              windowKey: desktop.keyOf(binding),
              gameProfileRef,
              signal: probeSignal,
              nowIso: new Date(clock.now()).toISOString(),
            });
            if (
              probe === undefined ||
              !('platform' in probe.envFingerprint) ||
              probe.envFingerprint.platform !== 'linux' ||
              probe.inputMode !== 'foreground' ||
              probe.captureMode !== 'x11_xgetimage'
            ) {
              throw new CapyAgentError(
                ERROR.DEVICE_INPUT_UNAVAILABLE,
                '未取得 X11 截帧和前台输入能力；不发送输入',
              );
            }
            assertGeometry(request, probe.envFingerprint);
            return probe;
          },
        };
      },
      ...(request.kind === 'workflow' && request.beforeDispatch !== undefined
        ? { beforeForegroundDispatch: request.beforeDispatch }
        : {}),
    };
    const common = {
      dataRoot,
      allowRoots: allowedRoots,
      sessionId,
      runId,
      gameProfileRef,
      modelProfileId: profileId,
    };
    const run = { ports, signal, launch: { executable: target } };
    if (request.kind === 'trace') {
      const { trace, replay } = request;
      const config: RunConfig = {
        ...common,
        mode: 'replay',
        goal: trace.goal,
        goalAssertions: trace.goal.goalAssertions,
      };
      return (
        await runComposition({ ...run, config, replay, entryAssertions: trace.entryAssertions })
      ).result;
    }
    const { workflow, workflowRef, params } = request;
    const config: RunConfig = {
      ...common,
      mode: 'rerun',
      goal: { text: workflow.name, taskGoalType: RERUN_TASK_GOAL_TYPE },
      goalAssertions: workflow.goalAssertions,
      params,
    };
    return (await runWorkflowReplayComposition({ ...run, config, workflow, workflowRef })).result;
  } finally {
    await desktop.close();
  }
};
