import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type {
  CaptureMode,
  DevicePort,
  Frame,
  InputMode,
  InputProbeResult,
  IntegrityLevel,
  WindowBinding,
  WindowFilter,
  WindowSummary,
} from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { GameProfileRef } from '../contracts/game.js';
import type { HostPort, LaunchResult } from '../contracts/host.js';
import type {
  Intent,
  LaunchEffect,
  TargetCandidate,
  TargetResolution,
  TargetSource,
  WindowKey,
} from '../contracts/run-context.js';
import type { ProbeOutcome, WindowAttachPort } from '../core/loop/ports.js';
import {
  buildEnvFingerprint,
  type ClaimedCapabilityAssessment,
  classifyCaptureResult,
  classifyInputProbeResult,
  type ProbeEnvironment,
} from './probe.js';

/**
 * Target resolution — authorization — claim protocol (0.2.0, I-02).
 *
 * 1. Discovery: enumerate already-running windows (and configured executables).
 * 2. Authorization: only allowed executables may be launched; unknown exes
 *    never launch blindly. Ambiguity never falls back to candidates[0].
 * 3. Claim: bind by hwnd with expected process/class and verify the returned
 *    identity (pid/class/process) before handing the binding to RunContext.
 */

export type TargetSpec = {
  executable?: string;
  /** Verified launch arguments (shortcut/UI resolved); never model-invented shell text. */
  args?: readonly string[];
  /** Verified working directory for a launch. */
  cwd?: string;
  processName?: string;
  className?: string;
  hwndHex?: string;
  pid?: number;
  launchIfMissing?: boolean;
  timeoutMs?: number;
};

export type TargetLookup = {
  device?: DevicePort;
  host?: HostPort;
  gameProfileRef?: GameProfileRef;
  allowedExecutables?: readonly string[];
  windows?: readonly WindowSummary[];
};

const PLACEHOLDER_PROFILE: GameProfileRef = {
  id: 'runtime-target',
  version: '0.0.0',
  contentHash: '0'.repeat(64),
};

export function processNameFromExecutable(executable: string): string {
  const normalized = executable.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base.length > 0 ? base : executable;
}

function executableAllowed(executable: string, allowed: readonly string[]): boolean {
  const target = executable.toLowerCase().replace(/\\/g, '/');
  const targetBase = processNameFromExecutable(target);
  return allowed.some((entry) => {
    const value = entry.toLowerCase().replace(/\\/g, '/');
    return value === target || processNameFromExecutable(value) === targetBase;
  });
}

function matchesSpec(window: WindowSummary, spec: TargetSpec): boolean {
  if (spec.hwndHex !== undefined && window.hwndHex.toLowerCase() !== spec.hwndHex.toLowerCase()) {
    return false;
  }
  if (spec.pid !== undefined && window.pid !== spec.pid) return false;
  if (
    spec.className !== undefined &&
    window.className.toLowerCase() !== spec.className.toLowerCase()
  ) {
    return false;
  }
  const expectedProcess =
    spec.processName ??
    (spec.executable === undefined ? undefined : processNameFromExecutable(spec.executable));
  if (
    expectedProcess !== undefined &&
    window.processName.toLowerCase() !== expectedProcess.toLowerCase()
  ) {
    return false;
  }
  return window.clientArea.width > 0 && window.clientArea.height > 0;
}

function windowsOf(args: TargetLookup & { spec: TargetSpec }): Promise<WindowSummary[]> {
  if (args.windows !== undefined) return Promise.resolve([...args.windows]);
  const device = args.device;
  if (device === undefined) return Promise.resolve([]);
  const filter: WindowFilter = {
    gameProfileRef: args.gameProfileRef ?? PLACEHOLDER_PROFILE,
    ...(args.spec.processName === undefined ? {} : { processName: args.spec.processName }),
    ...(args.spec.className === undefined ? {} : { className: args.spec.className }),
    includeMinimized: true,
  };
  return device.listWindows(filter).catch((error: unknown) => {
    if (error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND) return [];
    throw error;
  });
}

export async function discoverTargetCandidates(
  args: TargetLookup & { spec: TargetSpec },
): Promise<TargetCandidate[]> {
  const windows = await windowsOf(args);
  const candidates: TargetCandidate[] = windows
    .filter((window) => matchesSpec(window, args.spec))
    .map((window) => ({
      id: `window:${window.hwndHex}`,
      kind: 'window' as const,
      processName: window.processName,
      className: window.className,
      pid: window.pid,
      hwndHex: window.hwndHex,
      title: window.title,
      authorized: true,
    }));
  const executable = args.spec.executable;
  if (executable !== undefined && candidates.length === 0) {
    const allowed = executableAllowed(executable, args.allowedExecutables ?? []);
    candidates.push({
      id: `executable:${executable}`,
      kind: 'executable',
      processName: processNameFromExecutable(executable),
      executable,
      authorized: allowed,
      ...(allowed ? {} : { reason: 'executable_not_allowed' }),
    });
  }
  return candidates;
}

/** Pure resolution: one candidate → resolved; more than one → ambiguous (never candidates[0]). */
export function resolveTargetCandidate(candidates: readonly TargetCandidate[]): TargetResolution {
  if (candidates.length === 0) {
    return { status: 'missing', candidates: [], reason: 'no matching window or executable' };
  }
  if (candidates.length > 1) {
    return {
      status: 'ambiguous',
      candidates: [...candidates],
      reason: 'multiple windows match the target; specify pid, hwndHex, or exact process/class',
    };
  }
  const selected = candidates[0] as TargetCandidate;
  return { status: 'resolved', candidates: [selected], selected };
}

export type WindowIdentitySnapshot = {
  pid: number;
  hwndHex?: string;
  processName?: string;
  className?: string;
  processStartedAt?: string | null;
  desktopId?: string | null;
};

export type ClaimOptions = {
  device: DevicePort;
  candidate: TargetCandidate;
  gameProfileRef: GameProfileRef;
  signal?: AbortSignal;
  /** Identity observed at resolution time; rechecked before and after bind. */
  expectedKey?: WindowKey;
  /** Re-read authoritative window/process identity (read-only). */
  verifyIdentity?: () => Promise<WindowIdentitySnapshot | null>;
};

function assertSnapshotMatches(
  snapshot: WindowIdentitySnapshot | null,
  candidate: TargetCandidate,
  expectedKey: WindowKey | undefined,
  phase: 'before' | 'after',
): void {
  if (snapshot === null) {
    throw new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, `target disappeared ${phase} claim`);
  }
  if (candidate.pid !== undefined && snapshot.pid !== candidate.pid) {
    throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, `target pid changed ${phase} claim`);
  }
  if (
    candidate.hwndHex !== undefined &&
    snapshot.hwndHex !== undefined &&
    snapshot.hwndHex.toLowerCase() !== candidate.hwndHex.toLowerCase()
  ) {
    throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, `target hwnd changed ${phase} claim`);
  }
  if (
    candidate.processName !== undefined &&
    snapshot.processName !== undefined &&
    snapshot.processName.toLowerCase() !== candidate.processName.toLowerCase()
  ) {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      `target process changed ${phase} claim`,
    );
  }
  if (
    candidate.className !== undefined &&
    snapshot.className !== undefined &&
    snapshot.className.toLowerCase() !== candidate.className.toLowerCase()
  ) {
    throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, `target class changed ${phase} claim`);
  }
  if (expectedKey !== undefined) {
    if (snapshot.pid !== expectedKey.pid) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `target subject changed ${phase} claim`,
      );
    }
    if (
      snapshot.hwndHex !== undefined &&
      snapshot.hwndHex.toLowerCase() !== expectedKey.hwndHex.toLowerCase()
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `target window changed ${phase} claim`,
      );
    }
    if (
      snapshot.processStartedAt !== undefined &&
      snapshot.processStartedAt !== null &&
      snapshot.processStartedAt !== expectedKey.processStartedAt
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `target process instance changed ${phase} claim`,
      );
    }
  }
}

/** Bind the selected window and verify the claimed identity; throws on mismatch. */
export async function claimTargetWindow(args: ClaimOptions): Promise<WindowBinding> {
  const { candidate, device, gameProfileRef, expectedKey, verifyIdentity } = args;
  if (args.signal?.aborted === true) {
    throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'claim cancelled', { retryable: true });
  }
  if (candidate.kind !== 'window' || candidate.hwndHex === undefined) {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'only an existing window candidate can be claimed; launch the executable first',
    );
  }
  if (verifyIdentity !== undefined) {
    assertSnapshotMatches(await verifyIdentity(), candidate, expectedKey, 'before');
  }
  const binding = await device.bind({
    gameProfileRef,
    hwndHex: candidate.hwndHex,
    expected: {
      ...(candidate.processName === undefined ? {} : { processName: candidate.processName }),
      ...(candidate.className === undefined ? {} : { className: candidate.className }),
    },
  });
  if (binding.hwndHex.toLowerCase() !== candidate.hwndHex.toLowerCase()) {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      'bound hwnd differs from claimed target',
    );
  }
  if (candidate.pid !== undefined && binding.pid !== candidate.pid) {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      'bound pid differs from claimed target',
    );
  }
  if (
    candidate.processName !== undefined &&
    binding.processName.toLowerCase() !== candidate.processName.toLowerCase()
  ) {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      'bound process differs from claimed target',
    );
  }
  if (
    candidate.className !== undefined &&
    binding.className.toLowerCase() !== candidate.className.toLowerCase()
  ) {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      'bound class differs from claimed target',
    );
  }
  if (
    expectedKey !== undefined &&
    binding.processStartedAt !== undefined &&
    binding.processStartedAt !== expectedKey.processStartedAt
  ) {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      'bound process instance differs from claimed target',
    );
  }
  if (verifyIdentity !== undefined) {
    const after = await verifyIdentity();
    assertSnapshotMatches(after, candidate, expectedKey, 'after');
    if (
      after !== null &&
      binding.processStartedAt !== undefined &&
      after.processStartedAt !== undefined &&
      after.processStartedAt !== null &&
      after.processStartedAt !== binding.processStartedAt
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'process instance changed after bind',
      );
    }
  }
  return binding;
}

export type AcquireTargetOptions = TargetLookup & {
  spec: TargetSpec;
  device: DevicePort;
  host?: HostPort;
  gameProfileRef: GameProfileRef;
  signal?: AbortSignal;
  /** Called for unknown executables / launch authorization; returning false denies. */
  confirmLaunch?: (info: {
    executable: string;
    reason: string;
    args?: readonly string[];
    cwd?: string;
  }) => Promise<boolean>;
  clock?: { now(): number };
  sleep?: (ms: number) => Promise<void>;
  /** Poll interval while observing a launched target; default 500 ms (T10). */
  pollIntervalMs?: number;
  /** Resolved shortcut/launch facts; never arbitrary model text. */
  launch?: {
    readonly args?: readonly string[];
    readonly cwd?: string;
  };
  /** Optional identity recheck used before and after claim. */
  windowDetails?: (hwndHex: string) => Promise<WindowDetail | null>;
  processes?: readonly ProcessSnapshot[] | (() => Promise<readonly ProcessSnapshot[] | null>);
  keyRegistry?: WindowKeyRegistry;
  desktopId?: string;
  accountScope?: string;
};

export type AcquireTargetResult = {
  binding: WindowBinding;
  candidate: TargetCandidate;
  launched: boolean;
  waitedMs: number;
  candidates: TargetCandidate[];
  /** Present when identity evidence was available for the claimed window. */
  windowKey?: WindowKey;
};

function describeCandidates(candidates: readonly TargetCandidate[]): string {
  return candidates
    .map(
      (candidate) =>
        `${candidate.kind}:${candidate.processName ?? '?'}#${candidate.pid ?? '-'}` +
        (candidate.title === undefined || candidate.title.length === 0
          ? ''
          : ` "${candidate.title}"`),
    )
    .join(', ');
}

/**
 * Full resolve → authorize → claim flow. Existing unique window wins; if none
 * and `launchIfMissing` is true, only an authorized executable may launch, and
 * the newly created window is resolved by pid-first then new-pid uniqueness.
 */
export async function acquireTargetWindow(
  args: AcquireTargetOptions,
): Promise<AcquireTargetResult> {
  throwIfAborted(args.signal);
  const device = args.device;
  const clock = args.clock ?? { now: () => Date.now() };
  const sleep = args.sleep ?? ((ms: number) => defaultSleep(ms, args.signal));
  const started = clock.now();
  const keyRegistry = args.keyRegistry ?? new WindowKeyRegistry();
  const desktopId = args.desktopId ?? 'desktop:default';

  let candidates = await discoverTargetCandidates(args);
  let launchCandidate: TargetCandidate | undefined;
  if (candidates.length === 0 && args.spec.executable !== undefined) {
    const allowed = executableAllowed(args.spec.executable, args.allowedExecutables ?? []);
    launchCandidate = {
      id: `executable:${args.spec.executable}`,
      kind: 'executable',
      processName: processNameFromExecutable(args.spec.executable),
      executable: args.spec.executable,
      authorized: allowed,
      ...(allowed ? {} : { reason: 'executable_not_allowed' }),
    };
    candidates = [launchCandidate];
  }
  const initial = resolveTargetCandidate(candidates);
  if (initial.status === 'ambiguous') {
    throw new CapyAgentError(
      ERROR.DEVICE_BINDING_MISMATCH,
      `ambiguous target (${describeCandidates(initial.candidates)}): ${initial.reason ?? ''}`,
      { detail: 'ambiguous_target' },
    );
  }
  if (initial.status === 'resolved' && initial.selected?.kind === 'window') {
    const selected = initial.selected;
    const hwndHex = selected.hwndHex;
    const verifyIdentity =
      args.windowDetails !== undefined && hwndHex !== undefined
        ? async (): Promise<WindowIdentitySnapshot | null> => {
            const detail = await args.windowDetails?.(hwndHex);
            if (detail === null || detail === undefined) return null;
            return {
              pid: detail.pid,
              hwndHex: detail.hwndHex ?? hwndHex,
              ...(detail.processName === undefined ? {} : { processName: detail.processName }),
              ...(detail.className === undefined ? {} : { className: detail.className }),
              ...(detail.processStartedAt === undefined
                ? {}
                : { processStartedAt: detail.processStartedAt }),
              ...(detail.desktopId === undefined ? {} : { desktopId: detail.desktopId }),
            };
          }
        : undefined;
    const binding = await claimTargetWindow({
      device,
      candidate: selected,
      gameProfileRef: args.gameProfileRef,
      ...(args.signal === undefined ? {} : { signal: args.signal }),
      ...(verifyIdentity === undefined ? {} : { verifyIdentity }),
    });
    const windowKey = await keyForClaimedWindow({
      binding,
      keyRegistry,
      desktopId,
      accountScope: args.accountScope ?? 'default',
      ...(args.windowDetails === undefined ? {} : { windowDetails: args.windowDetails }),
      ...(args.processes === undefined ? {} : { processes: args.processes }),
    });
    return {
      binding,
      candidate: selected,
      launched: false,
      waitedMs: clock.now() - started,
      candidates: initial.candidates,
      ...(windowKey === undefined ? {} : { windowKey }),
    };
  }
  if (args.spec.launchIfMissing !== true || args.spec.executable === undefined) {
    throw new CapyAgentError(
      ERROR.DEVICE_WINDOW_NOT_FOUND,
      `no window matches target ${args.spec.processName ?? args.spec.executable ?? 'unknown'}`,
    );
  }
  if (args.host === undefined) {
    throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'host port is not wired for launching');
  }

  const executable = args.spec.executable;
  const launchArgs = args.launch?.args ?? args.spec.args ?? [];
  const launchCwd = args.launch?.cwd ?? args.spec.cwd;
  const allowed = executableAllowed(executable, args.allowedExecutables ?? []);
  const launchReason = launchCandidate?.reason ?? 'executable_not_allowed';
  if (!allowed || args.confirmLaunch !== undefined) {
    if (args.confirmLaunch === undefined) {
      throw new CapyAgentError(
        ERROR.AUTHORIZATION_REQUIRED,
        `executable ${executable} is not in the allowed list; authorization required`,
        { detail: 'unknown_executable' },
      );
    }
    const confirmed = await args.confirmLaunch({
      executable,
      reason: allowed ? 'confirmed' : launchReason,
      args: launchArgs,
      ...(launchCwd === undefined ? {} : { cwd: launchCwd }),
    });
    if (!confirmed) {
      throw new CapyAgentError(
        ERROR.AUTHORIZATION_REQUIRED,
        `launch of ${executable} was not authorized for this run`,
        { detail: 'unknown_executable' },
      );
    }
  }
  throwIfAborted(args.signal);

  const preLaunchWindows = await windowsOf({
    ...args,
    spec: {
      ...(args.spec.className === undefined ? {} : { className: args.spec.className }),
    },
  }).catch(() => []);
  const beforeIdentities = new Set(
    preLaunchWindows.map((window) => `${window.hwndHex.toLowerCase()}|${window.pid}`),
  );
  const beforePids = new Set(preLaunchWindows.map((window) => window.pid));
  const beforeHwnds = new Set(preLaunchWindows.map((window) => window.hwndHex.toLowerCase()));
  const beforeProcesses = await resolveProcessSnapshots(args.processes).catch(() => null);
  const beforeStartedByPid = new Map<number, string | null>();
  for (const process of beforeProcesses ?? []) {
    if (process.startedAt !== undefined)
      beforeStartedByPid.set(process.pid, process.startedAt ?? null);
  }

  const launched = await args.host.launch({
    executable,
    ...(launchArgs.length === 0 ? {} : { args: launchArgs }),
    ...(launchCwd === undefined ? {} : { cwd: launchCwd }),
  });
  const timeoutMs = args.spec.timeoutMs ?? 30_000;
  const pollIntervalMs = args.pollIntervalMs ?? 500;
  const expectedProcess = args.spec.processName ?? processNameFromExecutable(executable);
  const observedDescendants = new Set<number>();

  for (;;) {
    throwIfAborted(args.signal);
    const windows = await windowsOf({
      ...args,
      spec: {
        ...(args.spec.className === undefined ? {} : { className: args.spec.className }),
      },
    }).catch(() => []);
    const processes = await resolveProcessSnapshots(args.processes).catch(() => null);
    if (launched.pid !== undefined && processes !== null) {
      for (const process of processes) {
        if (isProcessDescendant(process.pid, launched.pid, processes)) {
          observedDescendants.add(process.pid);
        }
      }
    }

    const fresh: WindowSummary[] = [];
    for (const window of windows) {
      if (window.clientArea.width <= 0 || window.clientArea.height <= 0) continue;
      if (
        args.spec.className !== undefined &&
        window.className.toLowerCase() !== args.spec.className.toLowerCase()
      ) {
        continue;
      }
      if (args.spec.pid !== undefined && window.pid !== args.spec.pid) continue;
      if (
        args.spec.hwndHex !== undefined &&
        window.hwndHex.toLowerCase() !== args.spec.hwndHex.toLowerCase()
      ) {
        continue;
      }
      const detail = args.windowDetails
        ? await args.windowDetails(window.hwndHex).catch(() => null)
        : null;
      const process = processes?.find((entry) => entry.pid === window.pid);
      const startedAt = detail?.processStartedAt ?? process?.startedAt ?? null;
      const windowIdentity = `${window.hwndHex.toLowerCase()}|${window.pid}`;
      const wasKnownIdentity =
        beforeIdentities.has(windowIdentity) || beforeHwnds.has(window.hwndHex.toLowerCase());
      const startedChanged =
        startedAt !== null &&
        beforeStartedByPid.has(window.pid) &&
        beforeStartedByPid.get(window.pid) !== startedAt;
      const pidNew = !beforePids.has(window.pid) && !beforeHwnds.has(window.hwndHex.toLowerCase());
      const launchedPidMatches =
        launched.pid !== undefined &&
        window.pid === launched.pid &&
        (startedChanged ||
          !beforePids.has(window.pid) ||
          !beforeHwnds.has(window.hwndHex.toLowerCase()));
      const descendant =
        observedDescendants.has(window.pid) ||
        (launched.pid !== undefined &&
          processes !== null &&
          isProcessDescendant(window.pid, launched.pid, processes));
      const processMatches =
        args.spec.processName !== undefined
          ? window.processName.toLowerCase() === args.spec.processName.toLowerCase()
          : window.processName.toLowerCase() === expectedProcess.toLowerCase() ||
            descendant ||
            launchedPidMatches;
      if (!processMatches) continue;
      if (wasKnownIdentity && !startedChanged && !descendant && !launchedPidMatches) continue;
      if (launched.pid === undefined) {
        if (!pidNew) continue;
      } else if (!(pidNew || startedChanged || launchedPidMatches || descendant)) {
        continue;
      }
      fresh.push(window);
    }

    if (fresh.length > 1) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `ambiguous launched windows: ${describeCandidates(
          fresh.map((window) => ({
            id: `window:${window.hwndHex}`,
            kind: 'window' as const,
            processName: window.processName,
            className: window.className,
            pid: window.pid,
            hwndHex: window.hwndHex,
            title: window.title,
            authorized: true,
          })),
        )}`,
        { detail: 'ambiguous_target' },
      );
    }
    const only = fresh[0];
    if (only !== undefined) {
      const detail = args.windowDetails
        ? await args.windowDetails(only.hwndHex).catch(() => null)
        : null;
      const process = processes?.find((entry) => entry.pid === only.pid);
      const startedAt = detail?.processStartedAt ?? process?.startedAt ?? null;
      if ((args.windowDetails !== undefined || processes !== null) && startedAt === null) {
        throw new CapyAgentError(
          ERROR.DEVICE_BINDING_MISMATCH,
          'launched window process identity (start time) is unavailable; refusing to claim',
          { detail: 'process_identity_unavailable' },
        );
      }
      const candidate: TargetCandidate = {
        id: `window:${only.hwndHex}`,
        kind: 'window',
        processName: only.processName,
        className: only.className,
        pid: only.pid,
        hwndHex: only.hwndHex,
        title: only.title,
        authorized: true,
      };
      let expectedKey: WindowKey | undefined;
      if (startedAt !== null) {
        expectedKey = keyRegistry.keyFor({
          desktopId: detail?.desktopId ?? desktopId,
          pid: only.pid,
          processStartedAt: startedAt,
          hwndHex: only.hwndHex,
          accountScope: args.accountScope ?? 'default',
          bindingEnv: {
            className: only.className,
            clientArea: only.clientArea,
            dpi: only.dpi,
          },
        });
      }
      const verifyIdentity =
        args.windowDetails !== undefined
          ? async (): Promise<WindowIdentitySnapshot | null> => {
              const live = await args.windowDetails?.(only.hwndHex);
              if (live === null || live === undefined) return null;
              return {
                pid: live.pid,
                hwndHex: live.hwndHex ?? only.hwndHex,
                ...(live.processName === undefined ? {} : { processName: live.processName }),
                ...(live.className === undefined ? {} : { className: live.className }),
                ...(live.processStartedAt === undefined
                  ? {}
                  : { processStartedAt: live.processStartedAt }),
                ...(live.desktopId === undefined ? {} : { desktopId: live.desktopId }),
              };
            }
          : undefined;
      const binding = await claimTargetWindow({
        device,
        candidate,
        gameProfileRef: args.gameProfileRef,
        ...(args.signal === undefined ? {} : { signal: args.signal }),
        ...(expectedKey === undefined ? {} : { expectedKey }),
        ...(verifyIdentity === undefined ? {} : { verifyIdentity }),
      });
      return {
        binding,
        candidate,
        launched: true,
        waitedMs: clock.now() - started,
        candidates: [candidate],
        ...(expectedKey === undefined ? {} : { windowKey: expectedKey }),
      };
    }
    if (clock.now() - started >= timeoutMs) {
      throw new CapyAgentError(
        ERROR.DEVICE_WINDOW_NOT_FOUND,
        `no window for ${expectedProcess} within ${timeoutMs}ms of launching ${executable}`,
      );
    }
    await sleep(pollIntervalMs);
  }
}

/**
 * Loop-facing attach port for Work runs (and any runtime acquisition): resolves
 * candidates, asks for authorization when launching an unknown exe, claims the
 * unique window and returns a ProbeOutcome for subsequent vision/input.
 */
export type TargetAttachOptions = {
  device: DevicePort;
  host?: HostPort;
  gameProfileRef: GameProfileRef;
  allowedExecutables?: readonly string[];
  clock?: { now(): number };
  sleep?: (ms: number) => Promise<void>;
  confirmLaunch?: (info: { executable: string; reason: string }) => Promise<boolean>;
  /**
   * Verified input probe hook (T12/T13). Without a real measured probe this
   * port fails closed rather than assuming `post_message`/`frame_pool`.
   */
  probeFor?: (args: {
    device: DevicePort;
    binding: WindowBinding;
    windowKey?: WindowKey;
    gameProfileRef: GameProfileRef;
    signal: AbortSignal;
    nowIso: string;
  }) => Promise<ProbeOutcome>;
};

export function createTargetAttachPort(options: TargetAttachOptions): WindowAttachPort {
  return {
    async acquire({ request, signal }) {
      const action = request.action;
      const clock = options.clock ?? { now: () => Date.now() };
      const confirmLaunch =
        request.authorizationRef !== undefined || options.confirmLaunch !== undefined
          ? async (info: { executable: string; reason: string }): Promise<boolean> => {
              // An authorizationRef means the loop's authorization gate already
              // approved this dangerous launch; otherwise use the confirm hook.
              if (request.authorizationRef !== undefined) return true;
              return options.confirmLaunch === undefined ? false : options.confirmLaunch(info);
            }
          : undefined;
      const result = await acquireTargetWindow({
        device: options.device,
        ...(options.host === undefined ? {} : { host: options.host }),
        gameProfileRef: options.gameProfileRef,
        allowedExecutables: options.allowedExecutables ?? [],
        spec: {
          ...(action.executable === undefined ? {} : { executable: action.executable }),
          ...(action.processName === undefined ? {} : { processName: action.processName }),
          ...(action.className === undefined ? {} : { className: action.className }),
          ...(action.hwndHex === undefined ? {} : { hwndHex: action.hwndHex }),
          ...(action.pid === undefined ? {} : { pid: action.pid }),
          ...(action.launchIfMissing === undefined
            ? {}
            : { launchIfMissing: action.launchIfMissing }),
          ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
        },
        ...(confirmLaunch === undefined ? {} : { confirmLaunch }),
        ...(options.clock === undefined ? {} : { clock: options.clock }),
        ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        signal,
      });
      let probe: ProbeOutcome;
      if (options.probeFor !== undefined) {
        probe = await options.probeFor({
          device: options.device,
          binding: result.binding,
          ...(result.windowKey === undefined ? {} : { windowKey: result.windowKey }),
          gameProfileRef: options.gameProfileRef,
          signal,
          nowIso: new Date(clock.now()).toISOString(),
        });
      } else {
        const assessment = await assessClaimedWindow({
          device: options.device,
          binding: result.binding,
          signal,
        });
        if (assessment.capture.status !== 'verified') {
          throw new CapyAgentError(
            ERROR.DEVICE_CAPTURE_FAILED,
            `claimed window capture was not verified (${assessment.capture.status})`,
          );
        }
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          `claimed window has no verified input probe (capture=${assessment.capture.status}, input=${assessment.input.status})`,
          { detail: 'input_not_accepted' },
        );
      }
      return {
        binding: result.binding,
        probe,
        launched: result.launched,
        summary: `bound ${result.binding.processName} pid=${result.binding.pid} hwnd=${result.binding.hwndHex} title="${result.binding.title}" waitedMs=${result.waitedMs}`,
      };
    },
  };
}

/**
 * Measure what is actually known about a claimed window: read-only capture is
 * verified only by a real frame with dimensions; input is verified only by a
 * measured probe result. No default input mode or assumed integrity is used.
 */
export async function assessClaimedWindow(args: {
  device: DevicePort;
  binding: WindowBinding;
  signal?: AbortSignal;
  inputProbeResult?: InputProbeResult;
}): Promise<ClaimedCapabilityAssessment> {
  let capture: ClaimedCapabilityAssessment['capture'];
  try {
    const frame = await args.device.screenshot({
      ...(args.signal === undefined ? {} : { signal: args.signal }),
    });
    capture = classifyCaptureResult({
      mode: frame.mode,
      width: frame.width,
      height: frame.height,
      contentHash: frame.contentHash,
    });
  } catch (error) {
    if (args.signal?.aborted === true) throw error;
    const code = error instanceof CapyAgentError ? error.code : undefined;
    const message = error instanceof Error ? error.message : String(error);
    capture = classifyCaptureResult({
      ...(code === undefined ? {} : { errorCode: code }),
      errorMessage: message,
    });
  }
  let input = classifyInputProbeResult(args.inputProbeResult);
  if (args.inputProbeResult === undefined && args.device.capabilities().inputModes.length === 0) {
    input = { status: 'unsupported', reason: 'device exposes no input mode' };
  }
  return { capture, input };
}

/**
 * Build a ProbeOutcome only from explicit verified capture and input evidence.
 * Missing defaults, failed screenshots, assumed integrity or fallback geometry
 * throw instead of becoming probe success evidence.
 */
export function probeOutcomeForClaimedWindow(args: {
  device: DevicePort;
  binding: WindowBinding;
  gameProfileRef: GameProfileRef;
  assessment: ClaimedCapabilityAssessment;
  environment: ProbeEnvironment;
  nowIso: string;
  evidenceRefs?: ProbeOutcome['evidenceRefs'];
}): ProbeOutcome {
  const { assessment } = args;
  if (assessment.capture.status !== 'verified') {
    throw new CapyAgentError(
      ERROR.DEVICE_CAPTURE_FAILED,
      `claim probe needs a verified capture (got ${assessment.capture.status})`,
    );
  }
  if (assessment.input.status !== 'verified') {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      `claim probe needs measured input evidence (got ${assessment.input.status})`,
      { detail: 'input_not_accepted' },
    );
  }
  const { capture, input } = assessment;
  if (
    capture.mode === undefined ||
    capture.frameWidth === undefined ||
    capture.frameHeight === undefined ||
    capture.frameWidth <= 0 ||
    capture.frameHeight <= 0
  ) {
    throw new CapyAgentError(
      ERROR.DEVICE_CAPTURE_FAILED,
      'verified capture lacks measured frame dimensions',
    );
  }
  if (input.mode === undefined) {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'verified input lacks a measured input mode',
    );
  }
  const capabilities = args.device.capabilities();
  if (capabilities.platform !== 'windows' || capture.mode === 'x11_xgetimage') {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      'Linux targets require their own platform probe',
    );
  }
  const evidenceRefs: ProbeOutcome['evidenceRefs'] =
    args.evidenceRefs ??
    (capture.frameSha256 === undefined ? [] : [{ frameSha256: capture.frameSha256 }]);
  return {
    inputMode: input.mode,
    captureMode: capture.mode,
    cacheHit: false,
    evidenceRefs,
    clientArea: { ...args.binding.clientArea },
    envFingerprint: buildEnvFingerprint({
      binding: args.binding,
      gameProfileRef: args.gameProfileRef,
      capabilities,
      environment: args.environment,
      screenshotSpace: { width: capture.frameWidth, height: capture.frameHeight },
      captureMode: capture.mode,
      inputMode: input.mode,
      recordedAt: args.nowIso,
    }),
  };
}

/* ------------------------------------------------ T10 evidence discovery */

export type ProcessSnapshot = {
  readonly pid: number;
  readonly parentPid?: number | null;
  readonly processName: string;
  readonly executablePath?: string | null;
  readonly commandLine?: string | null;
  readonly startedAt?: string | null;
  readonly linuxStartTick?: string;
  readonly sessionId?: number;
};

export type ShortcutFact = {
  readonly name: string;
  readonly source: string;
  readonly targetPath: string;
  readonly arguments?: string;
  /** Parsed XDG Exec argv; a Windows shortcut continues to use arguments. */
  readonly argv?: readonly string[];
  readonly launchIdentity?: string;
  readonly workingDirectory?: string;
  readonly publisher?: string | null;
  readonly description?: string;
};

export type WindowDetail = {
  readonly pid: number;
  readonly hwndHex?: string;
  readonly processStartedAt?: string | null;
  readonly linuxStartTick?: string;
  readonly executablePath?: string | null;
  readonly desktopId?: string | null;
  readonly accountLabel?: string | null;
  readonly title?: string;
  readonly className?: string;
  readonly processName?: string;
  readonly clientArea?: WindowSummary['clientArea'];
  readonly dpi?: number;
};

/** Main-process continuity evidence, independent of the run's lease and generation. */
export type GuiWindowIdentity = Readonly<
  Pick<WindowKey, 'hwndHex' | 'pid' | 'processStartedAt' | 'desktopId'> & {
    className: string;
    processName: string;
    width: number;
    height: number;
    dpi: number;
    executablePath: string | null;
    linuxStartTick: string | undefined;
    accountAlias: string | undefined;
    hasAccountLabel: boolean;
    title: string;
  }
>;

export type TargetDiscoveryDeps = {
  readonly device?: DevicePort;
  readonly host?: HostPort;
  readonly windows?:
    | readonly WindowSummary[]
    | (() => Promise<readonly WindowSummary[]> | readonly WindowSummary[]);
  readonly windowDetails?: (hwndHex: string) => Promise<WindowDetail | null>;
  readonly processes?:
    | readonly ProcessSnapshot[]
    | (() => Promise<readonly ProcessSnapshot[] | null> | readonly ProcessSnapshot[] | null);
  readonly shortcuts?:
    | readonly ShortcutFact[]
    | (() => Promise<readonly ShortcutFact[] | null> | readonly ShortcutFact[] | null);
  readonly desktopId?: string;
  readonly allowedExecutables?: readonly string[];
  readonly gameProfileRef?: GameProfileRef;
  readonly clock?: { now(): number };
  readonly randomId?: () => string;
  readonly targetTtlMs?: number;
  readonly keyRegistry?: WindowKeyRegistry;
  readonly targetRegistry?: TargetRegistry;
  /** GUI work requires live window/account evidence that can be rechecked next turn. */
  readonly retainGuiWindowIdentity?: boolean;
  /** Prepares the identity before approval; the returned callback is not called without approval. */
  readonly linuxLaunch?: (
    launch: NonNullable<StoredTarget['launch']>,
    signal: AbortSignal,
  ) => Promise<{
    exeHash: string;
    dispatch: (beforeSpawn: () => void) => Promise<LaunchResult & { linuxStartTick: string }>;
  }>;
};

export type StoredTarget = {
  readonly targetId: string;
  readonly intent: Intent;
  readonly source: TargetSource;
  readonly candidate: TargetCandidate;
  readonly window?: WindowSummary;
  readonly windowKey?: WindowKey;
  readonly guiIdentity?: GuiWindowIdentity;
  readonly launch?: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly publisher?: string | null;
    readonly source?: string;
    readonly identity?: string;
  };
  readonly accountLabel?: string;
  readonly process?: ProcessSnapshot;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
};

export type LaunchAuthorizationInfo = {
  readonly targetId: string;
  readonly executable: string;
  readonly exeHash?: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly publisher?: string | null;
  readonly reason: string;
  readonly digest: string;
  readonly effect: LaunchEffect;
};

export type TargetAcquireOptions = {
  readonly host?: HostPort;
  readonly confirmLaunch?: (info: LaunchAuthorizationInfo) => Promise<boolean | (() => void)>;
  readonly clock?: { now(): number };
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly allowedExecutables?: readonly string[];
};

export type TargetWindowClaim = {
  readonly binding: WindowBinding;
  readonly windowKey: WindowKey;
  readonly guiIdentity?: GuiWindowIdentity;
};

export type ResolvedTargetAcquisition = TargetWindowClaim & {
  readonly targetId: string;
  readonly candidate: TargetCandidate;
  readonly launched: boolean;
  readonly waitedMs: number;
  readonly source: TargetSource;
  readonly launchEffect?: LaunchEffect;
};

function defaultTargetId(): string {
  return `tgt_${randomBytes(12).toString('hex')}`;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    cleanup();
    resolve();
  }, ms);
  timer.unref?.();
  const onAbort = (): void => {
    cleanup();
    reject(
      new CapyAgentError(ERROR.DEVICE_CANCELLED, 'target operation cancelled', { retryable: true }),
    );
  };
  const cleanup = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  };
  if (signal?.aborted === true) {
    cleanup();
    reject(
      new CapyAgentError(ERROR.DEVICE_CANCELLED, 'target operation cancelled', { retryable: true }),
    );
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }
  return promise;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new CapyAgentError(ERROR.DEVICE_CANCELLED, 'target operation cancelled', {
      retryable: true,
    });
  }
}

function canonicalJson(value: unknown): string {
  const canonicalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonicalize);
    if (input !== null && typeof input === 'object') {
      const source = input as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        const entry = source[key];
        if (entry !== undefined) sorted[key] = canonicalize(entry);
      }
      return sorted;
    }
    return input;
  };
  return JSON.stringify(canonicalize(value));
}

function stableDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function windowKeysEqual(a: WindowKey, b: WindowKey): boolean {
  return (
    a.desktopId === b.desktopId &&
    a.pid === b.pid &&
    a.processStartedAt === b.processStartedAt &&
    a.hwndHex.toLowerCase() === b.hwndHex.toLowerCase() &&
    a.generation === b.generation &&
    a.accountScope === b.accountScope
  );
}

/**
 * Main-process generation tracker. A generation increments whenever the same
 * window slot changes subject (pid / start time / account scope), the bound
 * environment changes, or the slot is explicitly retired after recreation.
 */
export class WindowKeyRegistry {
  private readonly states = new Map<
    string,
    {
      generation: number;
      subject: string;
      envDigest?: string;
      retired: boolean;
      lastKey: WindowKey;
    }
  >();

  keyFor(args: {
    desktopId: string;
    pid: number;
    processStartedAt: string;
    hwndHex: string;
    accountScope: string;
    bindingEnv?: unknown;
  }): WindowKey {
    if (
      args.desktopId.trim() === '' ||
      args.processStartedAt.trim() === '' ||
      args.hwndHex.trim() === '' ||
      args.accountScope.trim() === '' ||
      !Number.isInteger(args.pid) ||
      args.pid <= 0
    ) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'invalid window key fields');
    }
    const slot = `${args.desktopId.toLowerCase()}\u0000${args.hwndHex.toLowerCase()}`;
    const subject = [args.pid, args.processStartedAt, args.accountScope.toLowerCase()].join(
      '\u0000',
    );
    const envDigest = args.bindingEnv === undefined ? undefined : stableDigest(args.bindingEnv);
    const previous = this.states.get(slot);
    let generation = 0;
    if (previous !== undefined) {
      generation = previous.generation;
      const subjectChanged = previous.subject !== subject;
      const envChanged =
        previous.envDigest !== undefined &&
        envDigest !== undefined &&
        previous.envDigest !== envDigest;
      if (subjectChanged || envChanged || previous.retired) generation += 1;
    }
    const key: WindowKey = {
      desktopId: args.desktopId,
      pid: args.pid,
      processStartedAt: args.processStartedAt,
      hwndHex: args.hwndHex,
      generation,
      accountScope: args.accountScope,
    };
    this.states.set(slot, {
      generation,
      subject,
      ...(envDigest === undefined ? {} : { envDigest }),
      retired: false,
      lastKey: key,
    });
    return key;
  }

  /** Mark a window slot as recreated/lost; the next observation gets a new generation. */
  retire(key: Pick<WindowKey, 'desktopId' | 'hwndHex'>): void {
    const slot = `${key.desktopId.toLowerCase()}\u0000${key.hwndHex.toLowerCase()}`;
    const state = this.states.get(slot);
    if (state === undefined) return;
    state.retired = true;
  }

  isCurrent(key: WindowKey): boolean {
    const slot = `${key.desktopId.toLowerCase()}\u0000${key.hwndHex.toLowerCase()}`;
    const state = this.states.get(slot);
    if (state === undefined || state.retired) return false;
    return windowKeysEqual(state.lastKey, key) && state.generation === key.generation;
  }

  current(key: Pick<WindowKey, 'desktopId' | 'hwndHex'>): WindowKey | undefined {
    const slot = `${key.desktopId.toLowerCase()}\u0000${key.hwndHex.toLowerCase()}`;
    const state = this.states.get(slot);
    if (state === undefined || state.retired) return undefined;
    return state.lastKey;
  }

  clear(): void {
    this.states.clear();
  }
}

export class TargetRegistry {
  private readonly targets = new Map<string, StoredTarget>();
  private readonly clock: { now(): number };
  private readonly ttlMs: number;
  private readonly randomId: () => string;

  constructor(
    options: {
      clock?: { now(): number };
      ttlMs?: number;
      randomId?: () => string;
    } = {},
  ) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.ttlMs = options.ttlMs ?? 60_000;
    this.randomId = options.randomId ?? defaultTargetId;
  }

  add(
    entry: Omit<StoredTarget, 'targetId' | 'candidate' | 'createdAtMs' | 'expiresAtMs'>,
    candidate: Omit<TargetCandidate, 'id'>,
  ): StoredTarget {
    const targetId = this.randomId();
    const now = this.clock.now();
    const stored: StoredTarget = {
      ...entry,
      targetId,
      candidate: { ...candidate, id: targetId },
      createdAtMs: now,
      expiresAtMs: now + this.ttlMs,
    };
    this.targets.set(targetId, stored);
    return stored;
  }

  get(targetId: string): StoredTarget | undefined {
    this.prune();
    return this.targets.get(targetId);
  }

  delete(targetId: string): boolean {
    return this.targets.delete(targetId);
  }

  prune(now = this.clock.now()): void {
    for (const [targetId, target] of this.targets) {
      if (target.expiresAtMs <= now) this.targets.delete(targetId);
    }
  }

  list(): readonly StoredTarget[] {
    this.prune();
    return [...this.targets.values()];
  }

  clear(): void {
    this.targets.clear();
  }
}

export function parseShortcutArguments(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index] ?? '';
    if (ch === '\\' && raw[index + 1] === '"') {
      current += '"';
      hasToken = true;
      index += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch) && !inQuotes) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) args.push(current);
  return args;
}

function sanitizeLabel(value: string, maxLength = 80): string {
  const cleaned = value
    .replace(/[\p{Cc}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1)}…`;
}

function linuxTargetLabel(value: string, maxLength = 80): string {
  return sanitizeLabel(value.replace(/\p{Cf}/gu, ' '), maxLength);
}

function redactArguments(args: readonly string[], linux = false): string {
  return args
    .map((arg, index) => {
      const lower = arg.toLowerCase();
      if (
        linux &&
        /^(?:--?[^\s=]*(?:token|password|passwd|secret|api[-_]?key|credential)[^\s=]*)=/u.test(
          lower,
        )
      ) {
        return `${arg.slice(0, arg.indexOf('=') + 1)}<redacted>`;
      }
      const looksSecret =
        /(token|password|passwd|secret|api[-_]?key|credential)/.test(lower) ||
        (index > 0 &&
          /(token|password|passwd|secret|api[-_]?key|credential)/.test(
            (args[index - 1] ?? '').toLowerCase(),
          ));
      return looksSecret && !lower.startsWith('--') ? '<redacted>' : arg;
    })
    .join(' ')
    .slice(0, 120);
}

function basenameOf(path: string): string {
  return processNameFromExecutable(path);
}

function tokensOf(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[\s_\-./\\]+/)
    .filter((token) => token.length > 0);
}

function hintMatchesText(hint: string, text: string): boolean {
  const lowerHint = hint.trim().toLowerCase();
  if (lowerHint === '') return true;
  const lowerText = text.toLowerCase();
  if (lowerText.includes(lowerHint)) return true;
  const tokens = tokensOf(lowerHint);
  if (tokens.length === 0) return false;
  const textTokens = new Set(tokensOf(lowerText));
  return tokens.every((token) => textTokens.has(token) || lowerText.includes(token));
}

function containsAlias(text: string, alias: string): boolean {
  const lowerAlias = alias.trim().toLowerCase();
  if (lowerAlias === '') return false;
  const aliasTokens = tokensOf(lowerAlias);
  if (aliasTokens.length === 0) return false;
  const lower = text.toLowerCase();
  const textTokens = new Set(tokensOf(lower));
  if (lowerAlias.length <= 2 || (aliasTokens.length === 1 && lowerAlias.length <= 2)) {
    return textTokens.has(lowerAlias);
  }
  if (lower.includes(lowerAlias)) return true;
  return aliasTokens.every((token) => textTokens.has(token));
}

function isProcessDescendant(
  pid: number,
  ancestorPid: number,
  processes: readonly ProcessSnapshot[],
): boolean {
  if (pid === ancestorPid) return false;
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  let current = byPid.get(pid);
  const seen = new Set<number>();
  for (let depth = 0; depth < 64 && current !== undefined; depth += 1) {
    const parentPid = current.parentPid;
    if (parentPid === undefined || parentPid === null || parentPid <= 0) return false;
    if (parentPid === ancestorPid) return true;
    if (seen.has(parentPid)) return false;
    seen.add(parentPid);
    current = byPid.get(parentPid);
  }
  return false;
}

async function resolveProcessSnapshots(
  source:
    | readonly ProcessSnapshot[]
    | (() => Promise<readonly ProcessSnapshot[] | null> | readonly ProcessSnapshot[] | null)
    | undefined,
): Promise<readonly ProcessSnapshot[] | null> {
  if (source === undefined) return null;
  if (typeof source === 'function') return source();
  return source;
}

async function keyForClaimedWindow(args: {
  binding: WindowBinding;
  keyRegistry: WindowKeyRegistry;
  desktopId: string;
  accountScope: string;
  windowDetails?: (hwndHex: string) => Promise<WindowDetail | null>;
  processes?:
    | readonly ProcessSnapshot[]
    | (() => Promise<readonly ProcessSnapshot[] | null> | readonly ProcessSnapshot[] | null);
}): Promise<WindowKey | undefined> {
  const detail =
    args.windowDetails === undefined
      ? null
      : await args.windowDetails(args.binding.hwndHex).catch(() => null);
  let startedAt = args.binding.processStartedAt ?? detail?.processStartedAt ?? null;
  if (startedAt === null) {
    const processes = await resolveProcessSnapshots(args.processes).catch(() => null);
    startedAt = processes?.find((entry) => entry.pid === args.binding.pid)?.startedAt ?? null;
  }
  if (startedAt === null || startedAt === undefined || startedAt === '') return undefined;
  return args.keyRegistry.keyFor({
    desktopId: detail?.desktopId ?? args.desktopId,
    pid: args.binding.pid,
    processStartedAt: startedAt,
    hwndHex: args.binding.hwndHex,
    accountScope: args.accountScope,
    bindingEnv: {
      className: args.binding.className,
      clientArea: args.binding.clientArea,
      dpi: args.binding.dpi,
    },
  });
}

function launchEffectOf(args: {
  appLabel: string;
  executable: string;
  args?: readonly string[];
  cwd?: string;
  publisher?: string | null;
  reason: string;
  linux?: boolean;
}): LaunchEffect {
  const launchArgs = args.args ?? [];
  const summary = redactArguments(launchArgs, args.linux);
  return {
    appLabel: args.linux ? linuxTargetLabel(args.appLabel) : sanitizeLabel(args.appLabel, 80),
    executableName: args.linux
      ? linuxTargetLabel(posix.basename(args.executable))
      : basenameOf(args.executable),
    ...(args.publisher === undefined || args.publisher === null || args.publisher === ''
      ? {}
      : { publisher: sanitizeLabel(args.publisher, 80) }),
    ...(launchArgs.length === 0
      ? {}
      : { argumentsSummary: args.linux ? linuxTargetLabel(summary, 120) : summary }),
    ...(args.cwd === undefined || args.cwd === ''
      ? {}
      : { workingDirectoryLabel: sanitizeLabel(basenameOf(args.cwd), 80) }),
    reason: args.reason,
  };
}

type WindowEntry = {
  window: WindowSummary;
  detail: WindowDetail | null;
  process?: ProcessSnapshot;
  startedAt: string | null;
  desktopId: string;
  accountLabel?: string;
};

function windowEvidenceText(
  window: WindowSummary,
  detail: WindowDetail | null,
  process?: ProcessSnapshot,
): string {
  return [
    window.title,
    window.processName,
    window.className,
    detail?.title ?? '',
    detail?.processName ?? '',
    detail?.accountLabel ?? '',
    process?.processName ?? '',
    process?.commandLine ?? '',
    process?.executablePath ?? '',
  ].join(' ');
}

function windowMatchesHint(hint: string | undefined, entry: WindowEntry): boolean {
  if (hint === undefined || hint.trim() === '') return true;
  const texts = [
    entry.window.title,
    entry.window.processName,
    entry.window.className,
    entry.detail?.title ?? '',
    entry.detail?.processName ?? '',
    entry.detail?.executablePath ?? '',
    entry.process?.processName ?? '',
    entry.process?.executablePath ?? '',
    entry.process?.commandLine ?? '',
  ];
  return texts.some((text) => hintMatchesText(hint, text));
}

function windowEntryHasAlias(entry: WindowEntry, alias: string): boolean {
  return containsAlias(windowEvidenceText(entry.window, entry.detail, entry.process), alias);
}

function shortcutEvidenceText(shortcut: ShortcutFact): string {
  return [
    shortcut.name,
    shortcut.description ?? '',
    shortcut.arguments ?? '',
    basenameOf(shortcut.targetPath),
  ].join(' ');
}

function shortcutMatchesHint(hint: string | undefined, shortcut: ShortcutFact): boolean {
  if (hint === undefined || hint.trim() === '') return true;
  return (
    hintMatchesText(hint, shortcutEvidenceText(shortcut)) ||
    hintMatchesText(hint, shortcut.targetPath)
  );
}

function windowMatchesSpecStrict(window: WindowSummary, spec: TargetSpec): boolean {
  if (spec.hwndHex !== undefined && window.hwndHex.toLowerCase() !== spec.hwndHex.toLowerCase()) {
    return false;
  }
  if (spec.pid !== undefined && window.pid !== spec.pid) return false;
  if (
    spec.className !== undefined &&
    window.className.toLowerCase() !== spec.className.toLowerCase()
  ) {
    return false;
  }
  if (
    spec.processName !== undefined &&
    window.processName.toLowerCase() !== spec.processName.toLowerCase()
  ) {
    return false;
  }
  return window.clientArea.width > 0 && window.clientArea.height > 0;
}

function titleHasGuiAlias(title: string, alias: string): boolean {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(title);
}

function guiWindowIdentityOf(
  hwndHex: string,
  detail: WindowDetail | null,
  requestedAlias: string | undefined,
): GuiWindowIdentity | undefined {
  if (detail === null) return undefined;
  const { processStartedAt, desktopId, className, processName, clientArea, dpi, title } = detail;
  if (
    !processStartedAt ||
    !desktopId ||
    !className ||
    !processName ||
    title === undefined ||
    clientArea === undefined ||
    !(clientArea.width > 0 && clientArea.height > 0) ||
    dpi === undefined ||
    !(dpi > 0) ||
    (detail.hwndHex !== undefined && detail.hwndHex.toLowerCase() !== hwndHex.toLowerCase())
  ) {
    return undefined;
  }
  const label = detail.accountLabel?.trim().toLowerCase() || undefined;
  const alias = requestedAlias?.trim().toLowerCase();
  // Only the current label or authoritative title can verify the active account.
  if (
    alias !== undefined &&
    (!alias || (label ? label !== alias : !titleHasGuiAlias(title, alias)))
  ) {
    return undefined;
  }
  return Object.freeze({
    hwndHex,
    pid: detail.pid,
    processStartedAt,
    desktopId,
    className,
    processName,
    width: clientArea.width,
    height: clientArea.height,
    dpi,
    executablePath: detail.executablePath ?? null,
    linuxStartTick: detail.linuxStartTick,
    accountAlias: alias ?? label,
    hasAccountLabel: label !== undefined,
    title,
  });
}

function sameGuiWindow(a: GuiWindowIdentity, b: GuiWindowIdentity): boolean {
  return (
    a.hwndHex.toLowerCase() === b.hwndHex.toLowerCase() &&
    a.pid === b.pid &&
    a.processStartedAt === b.processStartedAt &&
    a.desktopId === b.desktopId &&
    a.className === b.className &&
    a.processName === b.processName &&
    a.width === b.width &&
    a.height === b.height &&
    a.dpi === b.dpi &&
    a.executablePath === b.executablePath &&
    a.linuxStartTick === b.linuxStartTick &&
    a.accountAlias === b.accountAlias &&
    (a.accountAlias !== undefined || a.title === b.title)
  );
}

export class TargetDiscovery {
  readonly keyRegistry: WindowKeyRegistry;
  readonly registry: TargetRegistry;
  private readonly deps: TargetDiscoveryDeps;
  private readonly clock: { now(): number };
  private readonly keyRegistryProvided: boolean;

  constructor(deps: TargetDiscoveryDeps = {}) {
    this.deps = deps;
    this.clock = deps.clock ?? { now: () => Date.now() };
    this.keyRegistry = deps.keyRegistry ?? new WindowKeyRegistry();
    this.keyRegistryProvided = deps.keyRegistry !== undefined;
    this.registry =
      deps.targetRegistry ??
      new TargetRegistry({
        clock: this.clock,
        ttlMs: deps.targetTtlMs ?? 60_000,
        ...(deps.randomId === undefined ? {} : { randomId: deps.randomId }),
      });
  }

  getTarget(targetId: string): StoredTarget | undefined {
    return this.registry.get(targetId);
  }

  /** Rebuild a short-lived candidate, never a launch or an authorization, on a new GUI turn. */
  async reidentifyWindow(
    expected: GuiWindowIdentity,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const windows = (await this.gatherWindows(signal)).filter(
      (window) =>
        window.pid === expected.pid &&
        window.hwndHex.toLowerCase() === expected.hwndHex.toLowerCase(),
    );
    if (windows.length !== 1) return undefined;
    const [entry] = await this.buildWindowEntries(windows, null, signal);
    if (!entry) return undefined;
    const identity = guiWindowIdentityOf(entry.window.hwndHex, entry.detail, expected.accountAlias);
    if (identity === undefined || !sameGuiWindow(identity, expected)) return undefined;
    return this.addWindowTarget(
      entry,
      {
        goal: '继续当前会话的窗口',
        ...(expected.accountAlias === undefined ? {} : { accountAlias: expected.accountAlias }),
      },
      identity,
    ).targetId;
  }

  private async gatherWindows(signal: AbortSignal): Promise<readonly WindowSummary[]> {
    throwIfAborted(signal);
    if (this.deps.windows !== undefined) {
      const value =
        typeof this.deps.windows === 'function' ? await this.deps.windows() : this.deps.windows;
      throwIfAborted(signal);
      return value;
    }
    if (this.deps.device === undefined) return [];
    try {
      const windows = await this.deps.device.listWindows({
        gameProfileRef: this.deps.gameProfileRef ?? PLACEHOLDER_PROFILE,
        includeMinimized: true,
      });
      throwIfAborted(signal);
      return windows;
    } catch (error) {
      if (error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND) {
        return [];
      }
      throw error;
    }
  }

  private async gatherProcesses(signal: AbortSignal): Promise<readonly ProcessSnapshot[] | null> {
    throwIfAborted(signal);
    const processes = await resolveProcessSnapshots(this.deps.processes);
    throwIfAborted(signal);
    return processes;
  }

  private async gatherShortcuts(signal: AbortSignal): Promise<readonly ShortcutFact[]> {
    throwIfAborted(signal);
    const source = this.deps.shortcuts;
    if (source === undefined) return [];
    const shortcuts = typeof source === 'function' ? await source() : source;
    throwIfAborted(signal);
    return shortcuts ?? [];
  }

  private async buildWindowEntries(
    windows: readonly WindowSummary[],
    processes: readonly ProcessSnapshot[] | null,
    signal: AbortSignal,
  ): Promise<WindowEntry[]> {
    const byPid = new Map<number, ProcessSnapshot>();
    for (const process of processes ?? []) byPid.set(process.pid, process);
    const entries: WindowEntry[] = [];
    for (const window of windows) {
      throwIfAborted(signal);
      if (window.clientArea.width <= 0 || window.clientArea.height <= 0) continue;
      const detail =
        this.deps.windowDetails === undefined
          ? null
          : await this.deps.windowDetails(window.hwndHex).catch(() => null);
      throwIfAborted(signal);
      const process = byPid.get(window.pid);
      const startedAt = detail?.processStartedAt ?? process?.startedAt ?? null;
      const desktopId =
        detail?.desktopId ??
        this.deps.desktopId ??
        (process?.sessionId === undefined ? 'desktop-default' : `session-${process.sessionId}`);
      const explicitLabel = detail?.accountLabel?.trim();
      const accountLabel =
        explicitLabel !== undefined && explicitLabel !== ''
          ? sanitizeLabel(explicitLabel, 40)
          : undefined;
      entries.push({
        window,
        detail,
        ...(process === undefined ? {} : { process }),
        startedAt: startedAt === null || startedAt === '' ? null : startedAt,
        desktopId,
        ...(accountLabel === undefined ? {} : { accountLabel }),
      });
    }
    return entries;
  }

  private guiKeyFor(identity: GuiWindowIdentity): WindowKey {
    return this.keyRegistry.keyFor({
      desktopId: identity.desktopId,
      pid: identity.pid,
      processStartedAt: identity.processStartedAt,
      hwndHex: identity.hwndHex,
      accountScope: identity.accountAlias ?? 'default',
      bindingEnv: {
        className: identity.className,
        clientArea: { width: identity.width, height: identity.height },
        dpi: identity.dpi,
      },
    });
  }

  private addWindowTarget(
    entry: WindowEntry,
    intent: Intent,
    verified?: GuiWindowIdentity,
  ): StoredTarget {
    const { window } = entry;
    const gui = this.deps.retainGuiWindowIdentity === true || verified !== undefined;
    const identity =
      verified ??
      (gui ? guiWindowIdentityOf(window.hwndHex, entry.detail, intent.accountAlias) : undefined);
    const guiIdentity = identity?.pid === window.pid ? identity : undefined;
    const accountLabel =
      entry.accountLabel ??
      (intent.accountAlias !== undefined &&
      (gui ? guiIdentity !== undefined : windowEntryHasAlias(entry, intent.accountAlias))
        ? intent.accountAlias
        : undefined);
    const windowKey =
      guiIdentity !== undefined
        ? this.guiKeyFor(guiIdentity)
        : !gui && entry.startedAt !== null
          ? this.keyRegistry.keyFor({
              desktopId: entry.desktopId,
              pid: window.pid,
              processStartedAt: entry.startedAt,
              hwndHex: window.hwndHex,
              accountScope: (accountLabel ?? 'default').toLowerCase(),
              bindingEnv: {
                className: window.className,
                clientArea: window.clientArea,
                dpi: window.dpi,
              },
            })
          : undefined;
    const candidate: Omit<TargetCandidate, 'id'> = {
      kind: 'window',
      processName: guiIdentity?.processName ?? window.processName,
      className: guiIdentity?.className ?? window.className,
      title: sanitizeLabel((gui ? entry.detail?.title : undefined) ?? window.title, 80),
      authorized: true,
      source: 'window',
      ...(accountLabel === undefined ? {} : { accountLabel }),
      ...(windowKey === undefined ? { reason: 'process_identity_unknown' } : {}),
    };
    return this.registry.add(
      {
        intent,
        source: 'window',
        window,
        ...(windowKey === undefined ? {} : { windowKey }),
        ...(guiIdentity === undefined ? {} : { guiIdentity }),
        ...(entry.process === undefined ? {} : { process: entry.process }),
        ...(accountLabel === undefined ? {} : { accountLabel }),
      },
      candidate,
    );
  }

  private addShortcutTarget(shortcut: ShortcutFact, intent: Intent): StoredTarget {
    const launchArgs =
      this.deps.linuxLaunch === undefined
        ? parseShortcutArguments(shortcut.arguments ?? '')
        : [...(shortcut.argv ?? [])];
    const launchCwd =
      shortcut.workingDirectory !== undefined && shortcut.workingDirectory.trim() !== ''
        ? shortcut.workingDirectory
        : undefined;
    const allowed =
      this.deps.linuxLaunch === undefined &&
      executableAllowed(shortcut.targetPath, this.deps.allowedExecutables ?? []);
    const accountLabel =
      intent.accountAlias !== undefined &&
      containsAlias(shortcutEvidenceText(shortcut), intent.accountAlias)
        ? intent.accountAlias
        : undefined;
    const appLabel = sanitizeLabel(shortcut.name, 80);
    const candidate: Omit<TargetCandidate, 'id'> = {
      kind: 'executable',
      processName:
        this.deps.linuxLaunch === undefined
          ? basenameOf(shortcut.targetPath)
          : linuxTargetLabel(posix.basename(shortcut.targetPath)),
      title: appLabel,
      authorized: allowed,
      source: 'shortcut',
      ...(allowed ? {} : { reason: 'executable_not_allowed' }),
      ...(accountLabel === undefined ? {} : { accountLabel }),
    };
    return this.registry.add(
      {
        intent,
        source: 'shortcut',
        launch: {
          executable: shortcut.targetPath,
          args: launchArgs,
          ...(launchCwd === undefined ? {} : { cwd: launchCwd }),
          publisher: shortcut.publisher ?? null,
          ...(shortcut.launchIdentity === undefined
            ? {}
            : {
                source: shortcut.source,
                identity: shortcut.launchIdentity,
              }),
        },
        ...(accountLabel === undefined ? {} : { accountLabel }),
      },
      candidate,
    );
  }

  private redactedCandidates(targets: readonly StoredTarget[]): TargetCandidate[] {
    return targets.map((target) => target.candidate);
  }

  private resolutionFrom(
    status: 'resolved' | 'ambiguous' | 'missing',
    targets: readonly StoredTarget[],
    selected: StoredTarget | undefined,
    reason: string,
    selectionReason?: string,
    source?: TargetSource,
  ): TargetResolution {
    const candidates = this.redactedCandidates(targets);
    const launchEffect =
      selected?.launch === undefined
        ? undefined
        : launchEffectOf({
            appLabel: selected.candidate.title ?? selected.candidate.processName ?? 'application',
            executable: selected.launch.executable,
            args: selected.launch.args,
            ...(selected.launch.cwd === undefined ? {} : { cwd: selected.launch.cwd }),
            publisher: selected.launch.publisher ?? null,
            reason: selectionReason ?? reason,
            linux: this.deps.linuxLaunch !== undefined,
          });
    return {
      status,
      candidates,
      ...(selected === undefined ? {} : { selected: selected.candidate }),
      ...(status === 'resolved' ? {} : { reason }),
      ...(source === undefined ? {} : { source }),
      ...(selectionReason === undefined ? {} : { selectionReason }),
      ...(launchEffect === undefined ? {} : { launchEffect }),
    };
  }

  /**
   * Resolve a target from evidence: running windows, process snapshots,
   * desktop/start-menu shortcuts and the user's semantic intent. Ambiguity
   * never falls back to `candidates[0]`.
   */
  async discoverTargets(intent: Intent, signal: AbortSignal): Promise<TargetResolution> {
    if (intent.goal.trim() === '') {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'intent.goal must not be empty');
    }
    throwIfAborted(signal);
    this.registry.prune();
    const [windows, processes, shortcuts] = await Promise.all([
      this.gatherWindows(signal),
      this.gatherProcesses(signal),
      this.gatherShortcuts(signal),
    ]);
    throwIfAborted(signal);
    const exactPath =
      this.deps.linuxLaunch !== undefined && intent.appHint?.startsWith('/')
        ? intent.appHint
        : undefined;
    const windowEntries = (await this.buildWindowEntries(windows, processes, signal)).filter(
      (entry) =>
        exactPath === undefined
          ? windowMatchesHint(intent.appHint, entry)
          : entry.detail?.executablePath === exactPath,
    );
    throwIfAborted(signal);

    let windowTargets = windowEntries.map((entry) => this.addWindowTarget(entry, intent));
    const accountAlias = intent.accountAlias;
    if (accountAlias !== undefined && windowTargets.length > 0) {
      const matching = this.deps.retainGuiWindowIdentity
        ? windowTargets.filter((target) => target.guiIdentity !== undefined)
        : windowEntries
            .filter((entry) => windowEntryHasAlias(entry, accountAlias))
            .map((entry) => this.addWindowTarget(entry, intent));
      if (matching.length === 0) {
        return this.resolutionFrom(
          'ambiguous',
          windowTargets,
          undefined,
          'account_alias_not_verified',
          undefined,
          'window',
        );
      }
      windowTargets = matching;
    }

    if (windowTargets.length > 0) {
      if (windowTargets.length > 1) {
        const labels = new Set(
          windowTargets
            .map((target) => target.accountLabel?.toLowerCase())
            .filter((label): label is string => label !== undefined),
        );
        const reason = labels.size > 1 ? 'account_conflict' : 'multiple_matching_windows';
        return this.resolutionFrom(
          'ambiguous',
          windowTargets,
          undefined,
          reason,
          undefined,
          'window',
        );
      }
      const selected = windowTargets[0] as StoredTarget;
      if (selected.windowKey === undefined) {
        return this.resolutionFrom(
          'ambiguous',
          windowTargets,
          undefined,
          'process_identity_unverified',
          undefined,
          'window',
        );
      }
      const selectionReason =
        this.deps.linuxLaunch === undefined
          ? intent.accountAlias === undefined
            ? 'single window matched intent'
            : `matched account alias ${intent.accountAlias}`
          : intent.accountAlias === undefined
            ? '已找到唯一匹配窗口'
            : `已核对窗口别名 ${linuxTargetLabel(intent.accountAlias)}`;
      return this.resolutionFrom(
        'resolved',
        windowTargets,
        selected,
        'resolved',
        selectionReason,
        'window',
      );
    }

    const matchingShortcuts = shortcuts.filter((shortcut) =>
      exactPath === undefined
        ? shortcutMatchesHint(intent.appHint, shortcut)
        : shortcut.targetPath === exactPath,
    );
    let shortcutTargets = matchingShortcuts.map((shortcut) =>
      this.addShortcutTarget(shortcut, intent),
    );
    if (intent.accountAlias !== undefined && shortcutTargets.length > 0) {
      const matching = matchingShortcuts.filter((shortcut) =>
        containsAlias(shortcutEvidenceText(shortcut), intent.accountAlias as string),
      );
      if (matching.length === 0) {
        return this.resolutionFrom(
          'ambiguous',
          shortcutTargets,
          undefined,
          'account_alias_not_verified',
          undefined,
          'shortcut',
        );
      }
      shortcutTargets = matching.map((shortcut) => this.addShortcutTarget(shortcut, intent));
    }

    if (shortcutTargets.length === 0) {
      const reason =
        this.deps.linuxLaunch === undefined
          ? intent.appHint === undefined
            ? 'no matching window or shortcut'
            : `no window or shortcut matched ${intent.appHint}`
          : intent.appHint === undefined
            ? '未找到匹配窗口或启动项'
            : `未找到与 ${linuxTargetLabel(intent.appHint)} 匹配的窗口或启动项`;
      return { status: 'missing', candidates: [], reason };
    }
    if (shortcutTargets.length > 1) {
      return this.resolutionFrom(
        'ambiguous',
        shortcutTargets,
        undefined,
        'multiple_matching_shortcuts',
        undefined,
        'shortcut',
      );
    }
    const selected = shortcutTargets[0] as StoredTarget;
    const selectionReason =
      this.deps.linuxLaunch === undefined
        ? intent.accountAlias === undefined
          ? 'single shortcut matched intent'
          : `matched account alias ${intent.accountAlias} in shortcut`
        : intent.accountAlias === undefined
          ? '已找到唯一匹配启动项'
          : `已核对启动项别名 ${linuxTargetLabel(intent.accountAlias)}`;
    return this.resolutionFrom(
      'resolved',
      shortcutTargets,
      selected,
      'resolved',
      selectionReason,
      'shortcut',
    );
  }

  private async identityForWindow(
    hwndHex: string,
    fallback: { pid: number; processName?: string; className?: string; processStartedAt?: string },
    signal: AbortSignal,
    knownWindow?: WindowSummary,
  ): Promise<WindowIdentitySnapshot | null> {
    if (this.deps.windowDetails !== undefined) {
      const detail = await this.deps.windowDetails(hwndHex).catch(() => null);
      if (detail === null) return null;
      return {
        pid: detail.pid,
        hwndHex: detail.hwndHex ?? hwndHex,
        ...(detail.processName === undefined ? {} : { processName: detail.processName }),
        ...(detail.className === undefined ? {} : { className: detail.className }),
        ...(detail.processStartedAt === undefined
          ? {}
          : { processStartedAt: detail.processStartedAt }),
        ...(detail.desktopId === undefined ? {} : { desktopId: detail.desktopId }),
      };
    }
    const windows = await this.gatherWindows(signal);
    const window =
      windows.find((entry) => entry.hwndHex.toLowerCase() === hwndHex.toLowerCase()) ?? knownWindow;
    if (window === undefined) return null;
    const processes = await this.gatherProcesses(signal).catch(() => null);
    const process = processes?.find((entry) => entry.pid === window.pid);
    const startedAt = process?.startedAt ?? fallback.processStartedAt ?? null;
    return {
      pid: window.pid,
      hwndHex: window.hwndHex,
      processName: window.processName,
      className: window.className,
      processStartedAt: startedAt,
      ...(this.deps.desktopId === undefined ? {} : { desktopId: this.deps.desktopId }),
    };
  }

  private async claimGuiWindow(
    device: DevicePort,
    candidate: TargetCandidate,
    windowKey: WindowKey,
    expected: GuiWindowIdentity,
    signal: AbortSignal,
  ): Promise<TargetWindowClaim> {
    const stale = () => {
      if (this.keyRegistry.isCurrent(windowKey)) this.keyRegistry.retire(windowKey);
      return new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'window identity or account could not be verified at bind',
        { detail: 'stale_window_key' },
      );
    };
    const verify = async () => {
      const detail = await this.deps.windowDetails?.(expected.hwndHex).catch(() => null);
      throwIfAborted(signal);
      const identity = guiWindowIdentityOf(expected.hwndHex, detail ?? null, expected.accountAlias);
      if (
        identity === undefined ||
        !sameGuiWindow(identity, expected) ||
        !this.keyRegistry.isCurrent(windowKey)
      ) {
        throw stale();
      }
      return identity;
    };
    await verify();
    const binding = await claimTargetWindow({
      device,
      candidate: {
        ...candidate,
        hwndHex: expected.hwndHex,
        pid: expected.pid,
        processName: expected.processName,
        className: expected.className,
      },
      gameProfileRef: this.deps.gameProfileRef ?? PLACEHOLDER_PROFILE,
      signal,
      expectedKey: windowKey,
    });
    const guiIdentity = await verify();
    if (
      binding.processStartedAt !== guiIdentity.processStartedAt ||
      binding.className !== guiIdentity.className ||
      binding.clientArea.width !== guiIdentity.width ||
      binding.clientArea.height !== guiIdentity.height ||
      binding.dpi !== guiIdentity.dpi ||
      (!guiIdentity.hasAccountLabel &&
        (guiIdentity.accountAlias === undefined
          ? binding.title !== guiIdentity.title
          : !titleHasGuiAlias(binding.title, guiIdentity.accountAlias)))
    ) {
      throw stale();
    }
    return { binding, windowKey, guiIdentity };
  }

  /** Claim a resolved window target with before/after identity rechecks. */
  async claimTarget(
    targetId: string,
    signal: AbortSignal,
  ): Promise<TargetWindowClaim & { readonly target: StoredTarget }> {
    throwIfAborted(signal);
    const stored = this.registry.get(targetId);
    if (stored === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'target id is unknown or expired');
    }
    if (stored.candidate.kind !== 'window' || stored.window === undefined) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'only a resolved window target can be claimed; acquire a launchable target first',
      );
    }
    if (this.deps.device === undefined) {
      throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'device port is not wired');
    }
    const expectedKey = stored.windowKey;
    if (expectedKey === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'target has no verified process identity; refusing to claim',
      );
    }
    if (stored.guiIdentity !== undefined) {
      const claimed = await this.claimGuiWindow(
        this.deps.device,
        stored.candidate,
        expectedKey,
        stored.guiIdentity,
        signal,
      );
      return { ...claimed, target: stored };
    }
    const window = stored.window;
    const fullCandidate: TargetCandidate = {
      ...stored.candidate,
      kind: 'window',
      processName: window.processName,
      className: window.className,
      pid: window.pid,
      hwndHex: window.hwndHex,
      title: window.title,
    };
    const verifyIdentity = (): Promise<WindowIdentitySnapshot | null> =>
      this.identityForWindow(
        window.hwndHex,
        {
          pid: window.pid,
          processName: window.processName,
          className: window.className,
          processStartedAt: expectedKey.processStartedAt,
        },
        signal,
        window,
      );
    const binding = await claimTargetWindow({
      device: this.deps.device,
      candidate: fullCandidate,
      gameProfileRef: this.deps.gameProfileRef ?? PLACEHOLDER_PROFILE,
      signal,
      expectedKey,
      verifyIdentity,
    });
    const liveKey = await keyForClaimedWindow({
      binding,
      keyRegistry: this.keyRegistry,
      desktopId: expectedKey.desktopId,
      accountScope: expectedKey.accountScope,
      ...(this.deps.windowDetails === undefined ? {} : { windowDetails: this.deps.windowDetails }),
      ...(this.deps.processes === undefined ? {} : { processes: this.deps.processes }),
    });
    if (liveKey === undefined || !windowKeysEqual(liveKey, expectedKey)) {
      this.keyRegistry.retire(expectedKey);
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'window identity or generation changed during claim; target is stale',
        { detail: 'stale_window_key' },
      );
    }
    return { binding, windowKey: liveKey, target: stored };
  }

  /**
   * Acquire a resolved target. Running windows are claimed after identity
   * rechecks; launchable targets go through the exact authorized launch effect
   * and are observed with bounded, cancellable polling until one new window is
   * attributable to the launch. Stale same-name windows are never returned.
   */
  async acquire(
    targetId: string,
    options: TargetAcquireOptions,
    signal: AbortSignal,
  ): Promise<ResolvedTargetAcquisition> {
    throwIfAborted(signal);
    const stored = this.registry.get(targetId);
    if (stored === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'target id is unknown or expired');
    }
    if (stored.candidate.kind === 'window') {
      const claimed = await this.claimTarget(targetId, signal);
      return {
        binding: claimed.binding,
        targetId,
        candidate: stored.candidate,
        windowKey: claimed.windowKey,
        ...(claimed.guiIdentity === undefined ? {} : { guiIdentity: claimed.guiIdentity }),
        launched: false,
        waitedMs: 0,
        source: stored.source,
      };
    }
    if (stored.launch === undefined) {
      throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'target has no launchable effect');
    }
    const host = options.host ?? this.deps.host;
    const linuxLaunch = this.deps.linuxLaunch;
    if (host === undefined && linuxLaunch === undefined) {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'host port is not wired for launching',
      );
    }
    const clock = options.clock ?? this.clock;
    const sleep = options.sleep ?? ((ms: number, abort?: AbortSignal) => defaultSleep(ms, abort));
    const started = clock.now();
    const launch = stored.launch;
    const allowedExecutables = options.allowedExecutables ?? this.deps.allowedExecutables ?? [];
    const allowedNow =
      linuxLaunch === undefined && executableAllowed(launch.executable, allowedExecutables);
    const prepared =
      linuxLaunch === undefined || options.confirmLaunch === undefined
        ? undefined
        : await linuxLaunch(launch, signal);
    const digest = stableDigest({
      executable: launch.executable,
      args: [...launch.args],
      cwd: launch.cwd ?? null,
    });
    const effect = launchEffectOf({
      appLabel: stored.candidate.title ?? stored.candidate.processName ?? 'application',
      executable: launch.executable,
      args: launch.args,
      ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
      publisher: launch.publisher ?? null,
      reason: intentLaunchReason(stored, allowedNow),
      linux: linuxLaunch !== undefined,
    });
    let beforeSpawn: (() => void) | undefined;
    if (!allowedNow || options.confirmLaunch !== undefined) {
      if (options.confirmLaunch === undefined) {
        throw new CapyAgentError(
          ERROR.AUTHORIZATION_REQUIRED,
          linuxLaunch === undefined
            ? `executable ${launch.executable} is not in the allowed list; authorization required`
            : `启动 ${linuxTargetLabel(launch.executable)} 需要明确审批`,
          { detail: 'unknown_executable' },
        );
      }
      const confirmed = await options.confirmLaunch({
        targetId,
        executable: launch.executable,
        ...(prepared === undefined ? {} : { exeHash: prepared.exeHash }),
        args: launch.args,
        ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
        publisher: launch.publisher ?? null,
        reason: effect.reason,
        digest,
        effect,
      });
      if (!confirmed || (prepared !== undefined && typeof confirmed !== 'function')) {
        throw new CapyAgentError(
          ERROR.AUTHORIZATION_REQUIRED,
          linuxLaunch === undefined
            ? `launch of ${launch.executable} was not authorized for this run`
            : `本轮未授权启动 ${linuxTargetLabel(launch.executable)}`,
          { detail: 'unknown_executable' },
        );
      }
      if (typeof confirmed === 'function') beforeSpawn = confirmed;
    }
    throwIfAborted(signal);
    const liveTarget = this.registry.get(targetId);
    if (liveTarget === undefined || liveTarget.launch === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'target expired before launch');
    }
    const liveDigest = stableDigest({
      executable: liveTarget.launch.executable,
      args: [...liveTarget.launch.args],
      cwd: liveTarget.launch.cwd ?? null,
    });
    if (liveDigest !== digest) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'launch effect changed after approval',
      );
    }

    const baselineWindows =
      linuxLaunch === undefined
        ? await this.gatherWindows(signal).catch(() => [])
        : await this.gatherWindows(signal);
    const baselineProcesses = await this.gatherProcesses(signal).catch(() => null);
    if (
      prepared !== undefined &&
      (baselineProcesses === null ||
        baselineProcesses.some((process) => process.executablePath === launch.executable))
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        '无法确认应用未在后台运行；请核对进程或打开已有窗口，避免重复启动',
      );
    }
    const baselineWindowIds = new Set(
      baselineWindows.map((window) => `${window.hwndHex.toLowerCase()}|${window.pid}`),
    );
    const baselineHwnds = new Set(baselineWindows.map((window) => window.hwndHex.toLowerCase()));
    const baselinePids = new Set(baselineWindows.map((window) => window.pid));
    const baselineStarted = new Map<number, string | null>();
    for (const process of baselineProcesses ?? []) {
      if (process.startedAt !== undefined)
        baselineStarted.set(process.pid, process.startedAt ?? null);
    }

    throwIfAborted(signal);
    const launchedLinux = await prepared?.dispatch(() => {
      throwIfAborted(signal);
      if (this.registry.get(targetId) !== liveTarget) {
        throw new CapyAgentError(
          ERROR.DEVICE_WINDOW_NOT_FOUND,
          '应用启动许可对应的目标已过期或已使用',
        );
      }
      if (beforeSpawn === undefined)
        throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '缺少当前启动授权');
      beforeSpawn();
      // Do not reuse this authorization if the process starts but attribution fails.
      this.registry.delete(targetId);
    });
    if (prepared === undefined) beforeSpawn?.();
    const launched =
      launchedLinux ??
      (await (host as HostPort).launch({
        executable: launch.executable,
        ...(launch.args.length === 0 ? {} : { args: launch.args }),
        ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
      }));
    const timeoutMs = options.timeoutMs ?? 30_000;
    const pollIntervalMs = options.pollIntervalMs ?? 500;
    const expectedProcess = basenameOf(launch.executable);
    const pollStarted = launchedLinux === undefined ? started : clock.now();
    const observedDescendants = new Set<number>();

    for (;;) {
      throwIfAborted(signal);
      const [windows, processes] = await Promise.all([
        this.gatherWindows(signal).catch(() => []),
        this.gatherProcesses(signal).catch(() => null),
      ]);
      throwIfAborted(signal);
      if (linuxLaunch === undefined && launched.pid !== undefined && processes !== null) {
        for (const process of processes) {
          if (isProcessDescendant(process.pid, launched.pid, processes)) {
            observedDescendants.add(process.pid);
          }
        }
      }
      const fresh: WindowEntry[] = [];
      for (const window of windows) {
        if (window.clientArea.width <= 0 || window.clientArea.height <= 0) continue;
        const detail =
          this.deps.windowDetails === undefined
            ? null
            : await this.deps.windowDetails(window.hwndHex).catch(() => null);
        const process = processes?.find((entry) => entry.pid === window.pid);
        const startedAt = detail?.processStartedAt ?? process?.startedAt ?? null;
        const windowId = `${window.hwndHex.toLowerCase()}|${window.pid}`;
        const wasKnown =
          baselineWindowIds.has(windowId) || baselineHwnds.has(window.hwndHex.toLowerCase());
        const startedChanged =
          startedAt !== null &&
          baselineStarted.has(window.pid) &&
          baselineStarted.get(window.pid) !== startedAt;
        const pidNew =
          !baselinePids.has(window.pid) && !baselineHwnds.has(window.hwndHex.toLowerCase());
        const launchedPidMatches =
          launched.pid !== undefined &&
          window.pid === launched.pid &&
          (startedChanged ||
            !baselinePids.has(window.pid) ||
            !baselineHwnds.has(window.hwndHex.toLowerCase()));
        const descendant =
          observedDescendants.has(window.pid) ||
          (launched.pid !== undefined &&
            processes !== null &&
            isProcessDescendant(window.pid, launched.pid, processes));
        const entry: WindowEntry = {
          window,
          detail,
          ...(process === undefined ? {} : { process }),
          startedAt: startedAt === null || startedAt === '' ? null : startedAt,
          desktopId:
            detail?.desktopId ??
            this.deps.desktopId ??
            (process?.sessionId === undefined ? 'desktop-default' : `session-${process.sessionId}`),
        };
        const hint = stored.intent.appHint;
        const processExePath = process?.executablePath;
        const appMatches =
          (hint !== undefined && windowMatchesHint(hint, entry)) ||
          window.processName.toLowerCase() === expectedProcess.toLowerCase() ||
          (processExePath !== undefined &&
            processExePath !== null &&
            basenameOf(processExePath).toLowerCase() === expectedProcess.toLowerCase());
        if (launchedLinux !== undefined) {
          // Match the independently verified XRes owner's start tick to the
          // process snapshot, and stop attributing descendants if the root exits.
          const root = processes?.find((candidate) => candidate.pid === launchedLinux.pid);
          if (
            launchedLinux.pid === undefined ||
            wasKnown ||
            detail?.processStartedAt == null ||
            detail.linuxStartTick === undefined ||
            root?.linuxStartTick !== launchedLinux.linuxStartTick ||
            root.executablePath !== launch.executable ||
            process?.linuxStartTick !== detail.linuxStartTick ||
            process.executablePath !== detail.executablePath ||
            !(launchedPidMatches || descendant)
          )
            continue;
        } else {
          if (!(appMatches || descendant || launchedPidMatches)) continue;
          if (wasKnown && !startedChanged && !descendant && !launchedPidMatches) continue;
          if (launched.pid === undefined) {
            if (!pidNew) continue;
          } else if (!(pidNew || startedChanged || launchedPidMatches || descendant)) {
            continue;
          }
        }
        fresh.push(entry);
      }
      if (fresh.length > 1) {
        throw new CapyAgentError(
          ERROR.DEVICE_BINDING_MISMATCH,
          `ambiguous launched windows (${fresh.length}); refusing to guess`,
          { detail: 'ambiguous_target' },
        );
      }
      const only = fresh[0];
      if (only !== undefined) {
        if (only.startedAt === null) {
          throw new CapyAgentError(
            ERROR.DEVICE_BINDING_MISMATCH,
            'launched window process identity (start time) is unavailable; refusing to claim',
            { detail: 'process_identity_unavailable' },
          );
        }
        const guiIdentity = this.deps.retainGuiWindowIdentity
          ? guiWindowIdentityOf(only.window.hwndHex, only.detail, stored.intent.accountAlias)
          : undefined;
        if (this.deps.retainGuiWindowIdentity && guiIdentity?.pid !== only.window.pid) {
          throw new CapyAgentError(
            ERROR.DEVICE_BINDING_MISMATCH,
            'launched window identity or account cannot be verified; refusing to claim',
          );
        }
        const accountLabel =
          only.accountLabel ??
          (stored.intent.accountAlias !== undefined &&
          windowEntryHasAlias(only, stored.intent.accountAlias)
            ? stored.intent.accountAlias
            : undefined);
        const windowKey =
          guiIdentity !== undefined
            ? this.guiKeyFor(guiIdentity)
            : this.keyRegistry.keyFor({
                desktopId: only.desktopId,
                pid: only.window.pid,
                processStartedAt: only.startedAt,
                hwndHex: only.window.hwndHex,
                accountScope: (accountLabel ?? 'default').toLowerCase(),
                bindingEnv: {
                  className: only.window.className,
                  clientArea: only.window.clientArea,
                  dpi: only.window.dpi,
                },
              });
        const candidate: TargetCandidate = {
          ...stored.candidate,
          kind: 'window',
          processName: only.window.processName,
          className: only.window.className,
          pid: only.window.pid,
          hwndHex: only.window.hwndHex,
          title: sanitizeLabel(guiIdentity?.title ?? only.window.title, 80),
          source: 'launcher',
        };
        if (this.deps.device === undefined) {
          throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, 'device port is not wired');
        }
        const claimed =
          guiIdentity !== undefined
            ? await this.claimGuiWindow(this.deps.device, candidate, windowKey, guiIdentity, signal)
            : {
                windowKey,
                binding: await claimTargetWindow({
                  device: this.deps.device,
                  candidate,
                  gameProfileRef: this.deps.gameProfileRef ?? PLACEHOLDER_PROFILE,
                  signal,
                  expectedKey: windowKey,
                  verifyIdentity: () =>
                    this.identityForWindow(
                      only.window.hwndHex,
                      {
                        pid: only.window.pid,
                        processName: only.window.processName,
                        className: only.window.className,
                        processStartedAt: windowKey.processStartedAt,
                      },
                      signal,
                      only.window,
                    ),
                }),
              };
        return {
          ...claimed,
          targetId,
          candidate,
          launched: true,
          waitedMs: clock.now() - started,
          source: 'launcher',
          launchEffect: effect,
        };
      }
      if (clock.now() - pollStarted >= timeoutMs) {
        throw new CapyAgentError(
          ERROR.DEVICE_WINDOW_NOT_FOUND,
          launchedLinux === undefined
            ? `no window appeared for ${expectedProcess} within ${timeoutMs}ms`
            : '已调用启动，但没有发现可核实的新窗口；请检查应用状态，不要自动重试',
          ...(launchedLinux === undefined ? [] : [{ detail: 'launch_outcome_uncertain' }]),
        );
      }
      await sleep(pollIntervalMs, signal);
    }
  }
}

function intentLaunchReason(stored: StoredTarget, allowedNow: boolean): string {
  if (!allowedNow) return 'executable_not_allowed';
  return stored.intent.accountAlias === undefined
    ? 'shortcut_matched_intent'
    : `shortcut_matched_account_${stored.intent.accountAlias}`;
}

export function createTargetDiscovery(deps: TargetDiscoveryDeps = {}): TargetDiscovery {
  return new TargetDiscovery(deps);
}

/**
 * Convenience wrapper for the documented `discoverTargets(intent, signal)`
 * operation. Pass the discovery instance (or dependencies) that own the
 * authorized window/process/shortcut sources.
 */
export async function discoverTargets(
  intent: Intent,
  signal: AbortSignal,
  discovery: TargetDiscovery | TargetDiscoveryDeps = {},
): Promise<TargetResolution> {
  const instance =
    discovery instanceof TargetDiscovery ? discovery : new TargetDiscovery(discovery);
  return instance.discoverTargets(intent, signal);
}
