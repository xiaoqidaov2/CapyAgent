import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ComposeRunOptions } from '../app/compose-run.js';
import { DesktopCoordinator } from '../app/desktop-coordinator.js';
import { createTargetDiscovery, WindowKeyRegistry } from '../app/target-resolver.js';
import type { WindowBinding, WindowSummary } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { Owner } from '../contracts/execution.js';
import type { HostPort } from '../contracts/host.js';
import type { WindowKey } from '../contracts/run-context.js';
import type { TargetAnchor } from '../contracts/workflow.js';
import { resolveTapPoint, type TapResolution } from '../core/loop/loop.js';
import { FileFrameStore } from '../core/trace/frame-store.js';
import { assertSafeSegment } from '../core/trace/fs-utils.js';
import { createLinuxHost } from '../device/linux/host.js';
import { nativeEnv, startNative } from '../device/linux/native-run.js';
import { detectLinuxDisplay, probeLinuxPortal } from '../device/linux/portal.js';
import {
  displayDesktopLabel,
  prepareLinuxDesktopLaunch,
  readLinuxProcesses,
  readLinuxShortcuts,
} from '../device/linux/targets.js';
import { LinuxRecognizer } from '../device/linux/vision.js';
import { LinuxX11Device, type X11Window } from '../device/linux/x11.js';
import type { ChatContext } from './chat-context.js';
import { recordLinuxWindow } from './composition-recording.js';

const PROFILE = { id: 'linux-x11-target', version: '0.0.0', contentHash: '0'.repeat(64) };

/** Run-local only: a hash from history, disk or another lease is not permission to read a frame. */
export function liveWindowFrames() {
  let latest: { sha256: string; data: Uint8Array; current: () => Promise<boolean> } | undefined;
  return {
    onObservedFrame(sha256: string, data: Uint8Array, current: () => Promise<boolean>) {
      latest = { sha256, data, current };
    },
    async frameBytes(ref: { sha256: string }) {
      const frame = latest;
      return frame && frame.sha256 === ref.sha256 && (await frame.current()) && latest === frame
        ? frame.data
        : undefined;
    },
    clear() {
      latest = undefined;
    },
  };
}

type DesktopOptions = Required<
  Pick<
    ComposeRunOptions,
    | 'deviceFactory'
    | 'disposeDevice'
    | 'targets'
    | 'coordinator'
    | 'recognizer'
    | 'probeFor'
    | 'frames'
    | 'foregroundOnly'
    | 'assertActiveBinding'
  >
> & {
  resolveVisualAnchor(
    target: TargetAnchor,
    signal: AbortSignal,
    observation: { leaseId: string; frameSha256: string },
  ): Promise<TapResolution>;
};

export type ChatDesktop = {
  device: LinuxX11Device;
  recognizer: LinuxRecognizer;
  options: DesktopOptions;
  keyOf(binding: WindowBinding): WindowKey;
  findExisting(executable: string, signal?: AbortSignal): Promise<WindowSummary>;
  close(): Promise<void>;
};

function oneWindow(windows: readonly X11Window[]): X11Window {
  if (windows.length === 1 && windows[0] !== undefined) return windows[0];
  if (windows.length === 0)
    throw new CapyAgentError(
      ERROR.DEVICE_WINDOW_NOT_FOUND,
      '没有找到身份可核实的已打开窗口；不会自动启动或切换前台',
    );
  const choices = windows
    .slice(0, 12)
    .map(
      ({ summary }) =>
        `${summary.hwndHex} · ${displayDesktopLabel(summary.title || summary.processName)}`,
    )
    .join(' / ');
  throw new CapyAgentError(
    ERROR.DEVICE_BINDING_MISMATCH,
    `目标不唯一：${choices}。请缩小范围或指定窗口标识`,
    { detail: 'ambiguous_target' },
  );
}

export function createChatDesktop(
  ctx: Pick<ChatContext, 'signal' | 'workspaceRoot' | 'dataRoot'>,
  runId: string,
  host: HostPort,
  options: { readonly retainGuiWindowIdentity?: boolean } = {},
): ChatDesktop {
  assertSafeSegment(runId, 'runId');
  const { signal, workspaceRoot } = ctx;
  const owner: Owner = { runId, agentId: 'main' };
  const registry = new WindowKeyRegistry();
  const keyOf = (binding: WindowBinding): WindowKey => {
    if (binding.processStartedAt === undefined)
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, '窗口没有可核实的进程启动时间');
    return registry.keyFor({
      desktopId: device.desktopId,
      pid: binding.pid,
      hwndHex: binding.hwndHex,
      processStartedAt: binding.processStartedAt,
      accountScope:
        registry.current({ desktopId: device.desktopId, hwndHex: binding.hwndHex })?.accountScope ??
        'default',
      bindingEnv: {
        className: binding.className,
        clientArea: binding.clientArea,
        dpi: binding.dpi,
      },
    });
  };
  const activeKey = (binding: WindowBinding): WindowKey | undefined => {
    const key = registry.current({ desktopId: device.desktopId, hwndHex: binding.hwndHex });
    return key?.pid === binding.pid && key.processStartedAt === binding.processStartedAt
      ? key
      : undefined;
  };
  const inputPermit = (binding: WindowBinding): number | undefined => {
    if (signal.aborted) return undefined;
    const key = activeKey(binding);
    if (key === undefined) return undefined;
    const holder = coordinator.foregroundHolder(device.desktopId);
    if (
      holder === undefined ||
      holder.owner.runId !== owner.runId ||
      holder.owner.agentId !== owner.agentId ||
      holder.hwndHex !== binding.hwndHex
    )
      return undefined;
    const permit = coordinator.leases.verifyForegroundSync(owner, holder.leaseId, key);
    return permit.ok && permit.lease.mode === 'write'
      ? Date.parse(permit.lease.expiresAt)
      : undefined;
  };
  // No X11 connection is made until a desktop operation needs the helper.
  const device = new LinuxX11Device({ inputPermit });
  const coordinator = new DesktopCoordinator({
    dbPath: join(ctx.dataRoot, 'leases.sqlite'),
    foreground: device,
    inputDrain: {
      async drain({ lease, reason }) {
        await device.drain();
        if (reason !== 'switch') device.unbind(lease.windowKey.hwndHex);
      },
    },
  });
  const recognizer = new LinuxRecognizer({ templateRoot: join(ctx.dataRoot, 'templates') });
  const targets = createTargetDiscovery({
    device,
    host,
    desktopId: device.desktopId,
    keyRegistry: registry,
    ...(options.retainGuiWindowIdentity ? { retainGuiWindowIdentity: true } : {}),
    gameProfileRef: PROFILE,
    async windows() {
      return (await device.windows(signal)).map(({ summary }) => summary);
    },
    processes: () => readLinuxProcesses(signal),
    shortcuts: () => readLinuxShortcuts({ signal }),
    async windowDetails(hwndHex) {
      const detail = await device.describe(hwndHex, signal);
      const linuxStartTick = detail.nativeIdentity[2];
      if (linuxStartTick === undefined) return null;
      return {
        ...detail.summary,
        desktopId: device.desktopId,
        processStartedAt: detail.processStartedAt,
        executablePath: detail.executablePath,
        linuxStartTick,
      };
    },
    linuxLaunch: (launch, signal) => prepareLinuxDesktopLaunch(launch, { workspaceRoot, signal }),
  });
  const frames = (leaseId: string): FileFrameStore => {
    assertSafeSegment(leaseId, 'leaseId');
    return new FileFrameStore(join(ctx.dataRoot, 'frames', runId, leaseId));
  };
  return {
    device,
    recognizer,
    keyOf,
    options: {
      deviceFactory: () => device,
      disposeDevice: false,
      recognizer,
      targets,
      coordinator,
      frames,
      foregroundOnly: true,
      assertActiveBinding: (binding) => device.assertActiveBinding(binding),
      async resolveVisualAnchor(target, callSignal, observation) {
        const binding = device.activeBinding;
        if (binding === undefined) return { kind: 'missing' };
        const key = activeKey(binding);
        if (key === undefined) return { kind: 'missing' };
        const verifyLease = async () => {
          signal.throwIfAborted();
          callSignal.throwIfAborted();
          const lease = await coordinator.validate(owner, observation.leaseId, key);
          device.assertActiveBinding(binding);
          return activeKey(binding) === key && lease.ok && lease.lease.mode === 'write';
        };
        if (!(await verifyLease())) return { kind: 'missing' };
        const frame = await device.observedFrame(observation.frameSha256, binding, callSignal);
        if (target.strategy === 'normalized' || target.strategy === 'fixed') {
          return (await verifyLease()) ? resolveTapPoint(target, []) : { kind: 'missing' };
        }
        const box = await recognizer.locate(target, frame, callSignal);
        if (
          box === undefined ||
          frame !== (await device.observedFrame(observation.frameSha256, binding, callSignal)) ||
          !(await verifyLease())
        )
          return { kind: 'missing' };
        const x = box.x + box.width / 2 + (target.offset?.dx ?? 0);
        const y = box.y + box.height / 2 + (target.offset?.dy ?? 0);
        return x < 0 || x > 1 || y < 0 || y > 1
          ? { kind: 'out_of_bounds' }
          : { kind: 'point', point: { x, y } };
      },
      async probeFor({ binding, windowKey, signal: probeSignal }) {
        device.assertActiveBinding(binding);
        const key = windowKey ?? keyOf(binding);
        const lease = coordinator
          .list()
          .find(
            (item) =>
              item.owner.runId === runId &&
              item.owner.agentId === owner.agentId &&
              item.windowKey.hwndHex === key.hwndHex &&
              item.windowKey.generation === key.generation,
          );
        if (lease === undefined)
          throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, '没有当前目标的屏幕观察租约');
        const frame = await device.screenshot({ signal: probeSignal });
        const envFingerprint = await device.fingerprint(frame, probeSignal);
        device.assertActiveBinding(binding);
        if (envFingerprint.inputMode !== 'foreground') {
          if (lease.mode === 'read') return undefined;
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            '当前 X11 会话不支持 XTEST 输入，只能申请观察租约',
          );
        }
        const frameRef = await frames(lease.leaseId).put(frame);
        return {
          inputMode: envFingerprint.inputMode,
          captureMode: frame.mode,
          cacheHit: false,
          evidenceRefs: [{ traceId: runId, frameSha256: frameRef.sha256 }],
          envFingerprint,
          clientArea: binding.clientArea,
        };
      },
    },
    async findExisting(executable, callSignal = signal) {
      return oneWindow(
        (await device.windows(callSignal)).filter((window) => window.executablePath === executable),
      ).summary;
    },
    async close() {
      try {
        await device.close();
      } finally {
        try {
          await coordinator.releaseOwner(owner);
        } finally {
          await coordinator.close();
          registry.clear();
        }
      }
    },
  };
}

export async function linuxDesktopDiagnostics(signal?: AbortSignal): Promise<string[]> {
  const display = detectLinuxDisplay();
  if (display === 'wayland') {
    const capabilities = await probeLinuxPortal({ ...(signal === undefined ? {} : { signal }) });
    return [
      '图形 · Wayland：不会把 XWayland 当作可绑定的 X11 桌面',
      capabilities.screenshot.reason,
      capabilities.screenCast.reason,
      capabilities.input.reason,
    ];
  }
  if (display === 'none') return ['图形 · 当前为无图形会话；文本、文件、进程和会话功能不依赖桌面'];
  const device = new LinuxX11Device();
  try {
    const [transport, ocr] = await Promise.all([
      device.probeTransport(signal),
      startNative('tesseract', ['--version'], {
        env: nativeEnv(process.env),
        signal,
        timeoutMs: 900,
        limit: 8192,
      }).done,
    ]);
    return [
      '图形 · X11：本地捕获后端可连接；需核实目标窗口与可见区域',
      transport.xtest
        ? '输入 · XTEST 传输可用；未实测目标应用接收，需前台焦点、租约和动作审批'
        : '输入 · XTEST 不可用；不会用其他方式替代',
      transport.recording
        ? '录制 · XInput2 发现本地鼠标；仅录制授权前台窗口的鼠标手势'
        : '录制 · 需要 XInput2、libXi.so.6 和可核实来源的本地物理鼠标',
      ocr.code === 0
        ? 'OCR · 找到 Tesseract；具体语言数据需在使用时验证'
        : 'OCR · 需要本机 Tesseract 及对应语言数据；像素和 PNG 模板识别仍可用',
    ];
  } catch (error) {
    return [
      `图形 · X11 不可用：${error instanceof Error ? error.message : '会话或本地辅助程序不可用'}`,
    ];
  } finally {
    await device.close();
  }
}

export async function desktopCommand(ctx: ChatContext, line: string): Promise<boolean> {
  const [command, ...rest] = line.trim().split(/\s+/u);
  const hint = rest.join(' ');
  if (command !== '/desktop' && command !== '/record') return false;
  if (command === '/desktop') {
    if (hint !== '') throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '用法：/desktop');
    const display = detectLinuxDisplay();
    if (display !== 'x11') {
      for (const item of await linuxDesktopDiagnostics(ctx.signal)) ctx.print(item);
      return true;
    }
    const device = new LinuxX11Device();
    try {
      const windows = await device.windows(ctx.signal);
      if (windows.length === 0) ctx.print('没有可核实的可见 X11 窗口');
      for (const { summary, executablePath } of windows.slice(0, 80))
        ctx.print(
          `${summary.hwndHex} · ${displayDesktopLabel(summary.title || summary.className)} · ${displayDesktopLabel(executablePath)}`,
        );
      if (windows.length > 80) ctx.print(`仅列出前 80 个（共 ${windows.length} 个）`);
    } finally {
      await device.close();
    }
    return true;
  }
  if (!ctx.interactive)
    throw new CapyAgentError(
      ERROR.AUTHORIZATION_REQUIRED,
      '录制需要终端中的新确认，不支持管道自动批准',
    );
  if (hint === '')
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      '用法：/record <窗口标识、标题或程序绝对路径>',
    );
  // /record captures Linux X11/XInput2 gestures (recordLinuxWindow); it has
  // no Windows variant in chat, so refuse readably before touching LinuxHost.
  if (process.platform !== 'linux')
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      `/record 是 Linux X11 录制，当前平台是 ${process.platform}，不支持`,
      { detail: 'linux_record_unsupported' },
    );
  const traceId = `record-${randomUUID()}`;
  const owner: Owner = { runId: traceId, agentId: 'main' };
  const host = createLinuxHost({
    workspaceRoot: ctx.workspaceRoot,
    allowedRoots: [ctx.workspaceRoot],
    allowedExecutables: [],
  });
  const desktop = createChatDesktop(ctx, traceId, host);
  const {
    device,
    recognizer,
    options: { coordinator },
  } = desktop;
  try {
    const needle = hint.toLowerCase();
    const target = oneWindow(
      (await device.windows(ctx.signal)).filter((window) =>
        hint.startsWith('/')
          ? window.executablePath === hint
          : needle.startsWith('0x')
            ? window.summary.hwndHex === needle
            : [window.summary.title, window.summary.className, window.summary.processName].some(
                (text) => text.toLowerCase().includes(needle),
              ),
      ),
    );
    const label = displayDesktopLabel(target.summary.title || target.summary.processName);
    const transport = await device.probeTransport(ctx.signal);
    if (!transport.recording)
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        '录制需要 XInput2、libXi.so.6 和可核实来源的本地物理鼠标',
      );
    const accepted = await ctx.confirm(
      `录制 ${label}（${target.summary.hwndHex}，PID ${target.summary.pid}，${displayDesktopLabel(target.executablePath)}）12 秒？只记录该前台窗口的鼠标手势，并在本地保留截图。不要在窗口中打开敏感内容或键入数据。确认后请在 8 秒内切回目标。`,
      ctx.signal,
    );
    if (!accepted) {
      ctx.print('未录制：未获确认');
      return true;
    }
    const binding = await device.bind(
      {
        hwndHex: target.summary.hwndHex,
        gameProfileRef: PROFILE,
        expected: { className: target.summary.className, processName: target.summary.processName },
      },
      { expectedWindow: target, signal: ctx.signal },
    );
    const key = desktop.keyOf(binding);
    const grant = await coordinator.acquire(owner, key, 'write', ctx.signal);
    if (!grant.ok)
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, `无法申请录制租约：${grant.code}`);
    const leaseId = grant.lease.leaseId;
    ctx.print('请在 8 秒内让已确认的窗口回到前台；不会自动切换窗口。');
    const deadline = performance.now() + 8000;
    for (;;) {
      ctx.signal.throwIfAborted();
      if (performance.now() >= deadline)
        throw new CapyAgentError(
          ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
          '等待目标窗口回到前台超时，未开始录制',
        );
      const valid = await coordinator.validate(owner, leaseId, key);
      if (!valid.ok)
        throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, '等待期间录制租约已失效');
      if ((await device.queryWindowState(ctx.signal)).foregroundHwndHex === binding.hwndHex) break;
      await delay(100, undefined, { signal: ctx.signal });
    }
    const result = await coordinator.withForeground(
      { owner, leaseId, windowKey: key, signal: ctx.signal },
      () =>
        recordLinuxWindow({
          dataRoot: ctx.dataRoot,
          traceId,
          leaseId,
          device,
          recognizer,
          executable: target.executablePath,
          label,
          durationMs: 12_000,
          signal: ctx.signal,
          leaseAlive: () => coordinator.leases.verifyForegroundSync(owner, leaseId, key).ok,
          onReady: () =>
            ctx.print('录制中（12 秒）；请只使用鼠标，保持目标前台和窗口尺寸，连续动作间略作停顿'),
        }),
    );
    if (!result.ok)
      throw new CapyAgentError(
        ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
        '要录制的窗口未处于前台，或租约已失效',
      );
    ctx.print(
      `录制 ${traceId} · ${result.value.steps.length} 步 · ${result.value.result === 'success' ? '已保存实际画面断言；复演仍需审批' : '证据不足或已停止，仅可回放查看，不可复演'}`,
    );
    return true;
  } finally {
    await desktop.close();
  }
}
