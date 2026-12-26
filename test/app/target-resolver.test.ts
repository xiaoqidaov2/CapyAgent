import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessClaimedWindow,
  createTargetDiscovery,
  type ProcessSnapshot,
  parseShortcutArguments,
  probeOutcomeForClaimedWindow,
  type ShortcutFact,
  TargetDiscovery,
  type WindowDetail,
  WindowKeyRegistry,
  windowKeysEqual,
} from '../../src/app/target-resolver.js';
import type {
  DeviceCapabilities,
  DevicePort,
  DragOptions,
  Frame,
  InputDispatchResult,
  InputOptions,
  InputProbeResult,
  ProbePlan,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
  WindowFilter,
  WindowState,
  WindowSummary,
  WindowTarget,
} from '../../src/contracts/device.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { HostPort, LaunchResult } from '../../src/contracts/host.js';
import type { Intent } from '../../src/contracts/run-context.js';
import {
  buildShortcutScript,
  discoverShortcuts,
  parseShortcutOutput,
} from '../../src/device/windows/shortcuts.js';

const GAME_REF = { id: 'mock-game', version: '1.0.0', contentHash: 'f'.repeat(64) };
const SIGNAL = new AbortController().signal;

const CAPABILITIES: DeviceCapabilities = {
  platform: 'windows',
  captureModes: ['frame_pool', 'print_window'],
  inputModes: ['post_message', 'send_message_with_window_pos', 'foreground'],
  anchoredTouchAvailability: 'available',
  maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
  piVersion: '1.8.0',
  binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
  windowsBuild: '10.0.26200',
};

function windowSummary(
  hwndHex: string,
  pid: number,
  overrides: Partial<WindowSummary> = {},
): WindowSummary {
  return {
    hwndHex,
    pid,
    title: 'Slay the Spire 2',
    className: 'UnityWndClass',
    processName: 'SlayTheSpire2.exe',
    clientArea: { width: 1920, height: 1013 },
    dpi: 96,
    minimized: false,
    ...overrides,
  };
}

function fakeFrame(width = 960, height = 540): Frame {
  return {
    data: new Uint8Array([137, 80, 78, 71]),
    mime: 'image/png',
    width,
    height,
    space: 'screenshot',
    mode: 'frame_pool',
    capturedAt: '2026-12-23T00:00:00.000Z',
    captureMs: 5,
    contentHash: 'a'.repeat(64),
  };
}

type FakeDeviceOptions = {
  windows?: WindowSummary[];
  details?: Map<string, WindowDetail>;
  screenshotError?: CapyAgentError;
  screenshotSize?: { width: number; height: number };
};

class FakeTargetDevice implements DevicePort {
  windows: WindowSummary[];
  details: Map<string, WindowDetail>;
  bindCalls: string[] = [];
  bindsByHwnd: Record<string, number> = {};
  screenshotCalls = 0;
  screenshotError: CapyAgentError | undefined;
  screenshotSize: { width: number; height: number };

  constructor(options: FakeDeviceOptions = {}) {
    this.windows = options.windows ?? [];
    this.details = options.details ?? new Map();
    this.screenshotError = options.screenshotError;
    this.screenshotSize = options.screenshotSize ?? { width: 960, height: 540 };
  }

  capabilities(): DeviceCapabilities {
    return CAPABILITIES;
  }

  async listWindows(_filter: WindowFilter): Promise<WindowSummary[]> {
    return this.windows.map((window) => ({ ...window }));
  }

  async bind(target: WindowTarget): Promise<WindowBinding> {
    this.bindCalls.push(target.hwndHex);
    const summary = this.windows.find(
      (window) => window.hwndHex.toLowerCase() === target.hwndHex.toLowerCase(),
    );
    if (summary === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'window disappeared');
    }
    if (
      target.expected?.processName !== undefined &&
      target.expected.processName.toLowerCase() !== summary.processName.toLowerCase()
    ) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'process mismatch');
    }
    if (
      target.expected?.className !== undefined &&
      target.expected.className !== summary.className
    ) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'class mismatch');
    }
    this.bindsByHwnd[target.hwndHex] = (this.bindsByHwnd[target.hwndHex] ?? 0) + 1;
    const detail = this.details.get(target.hwndHex);
    return {
      bindingId: `binding-${target.hwndHex}`,
      hwndHex: summary.hwndHex,
      pid: summary.pid,
      ...(detail?.processStartedAt === undefined || detail.processStartedAt === null
        ? {}
        : { processStartedAt: detail.processStartedAt }),
      title: summary.title,
      className: summary.className,
      processName: summary.processName,
      clientArea: { ...summary.clientArea },
      dpi: summary.dpi,
      windowMode: 'windowed',
      minimized: summary.minimized,
      monitor: { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, primary: true },
      boundAt: '2026-12-23T00:00:00.000Z',
    };
  }

  async screenshot(_opts?: ScreenshotOptions): Promise<Frame> {
    this.screenshotCalls += 1;
    if (this.screenshotError !== undefined) throw this.screenshotError;
    return fakeFrame(this.screenshotSize.width, this.screenshotSize.height);
  }

  async screenshotStable(_opts?: StableScreenshotOptions): Promise<StableFrame> {
    throw new Error('not used');
  }

  async click(_point: { x: number; y: number }, _opts: InputOptions): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async drag(
    _from: { x: number; y: number },
    _to: { x: number; y: number },
    _opts: DragOptions,
  ): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async key(_keys: string[], _opts: InputOptions): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async wait(_ms: number, _signal?: AbortSignal): Promise<void> {
    throw new Error('not used');
  }

  async queryWindowState(): Promise<WindowState> {
    throw new Error('not used');
  }

  async probeInput(_plan: ProbePlan, _signal?: AbortSignal): Promise<InputProbeResult> {
    throw new Error('not used');
  }

  cancel(): void {}
}

class FakeTargetHost implements HostPort {
  launches: { executable: string; args?: readonly string[]; cwd?: string }[] = [];
  onLaunch:
    | ((args: { executable: string; args?: readonly string[]; cwd?: string }) => LaunchResult)
    | undefined;
  launchResult: LaunchResult = { pid: 9000, executable: 'launcher.exe' };

  async launch(args: {
    executable: string;
    args?: readonly string[];
    cwd?: string;
  }): Promise<LaunchResult> {
    this.launches.push(args);
    return this.onLaunch === undefined ? this.launchResult : this.onLaunch(args);
  }

  async runShell(): Promise<never> {
    throw new Error('not used');
  }
  async statPath(): Promise<never> {
    throw new Error('not used');
  }
  async readFile(): Promise<never> {
    throw new Error('not used');
  }
  async writeFile(): Promise<void> {
    throw new Error('not used');
  }
  async applyPatch(): Promise<never> {
    throw new Error('not used');
  }
  async deletePath(): Promise<never> {
    throw new Error('not used');
  }
  async movePath(): Promise<never> {
    throw new Error('not used');
  }
  async makeDir(): Promise<never> {
    throw new Error('not used');
  }
  async searchFiles(): Promise<never> {
    throw new Error('not used');
  }
  async listDir(): Promise<never> {
    throw new Error('not used');
  }
  async osClick(): Promise<void> {
    throw new Error('not used');
  }
  async osKey(): Promise<void> {
    throw new Error('not used');
  }
  async clipboardRead(): Promise<string> {
    throw new Error('not used');
  }
  async clipboardWrite(): Promise<void> {
    throw new Error('not used');
  }
}

function manualClock(start = Date.UTC(2026, 11, 23, 0, 0, 0)): {
  now(): number;
  advance(ms: number): void;
} {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

function twinAccounts(): {
  device: FakeTargetDevice;
  windows: WindowSummary[];
  details: Map<string, WindowDetail>;
  processes: ProcessSnapshot[];
} {
  const windows = [
    windowSummary('0x000000000000AAAA', 4242, { title: 'Slay the Spire 2 - Practice A' }),
    windowSummary('0x000000000000BBBB', 5252, { title: 'Slay the Spire 2 - Work B' }),
  ];
  const details = new Map<string, WindowDetail>([
    [
      windows[0]!.hwndHex,
      { pid: 4242, processStartedAt: '2026-12-22T10:00:00.000Z', desktopId: 'session-1:Default' },
    ],
    [
      windows[1]!.hwndHex,
      { pid: 5252, processStartedAt: '2026-12-22T11:00:00.000Z', desktopId: 'session-1:Default' },
    ],
  ]);
  const processes: ProcessSnapshot[] = [
    { pid: 4242, processName: 'SlayTheSpire2.exe', startedAt: '2026-12-22T10:00:00.000Z' },
    { pid: 5252, processName: 'SlayTheSpire2.exe', startedAt: '2026-12-22T11:00:00.000Z' },
  ];
  const device = new FakeTargetDevice({ windows, details });
  return { device, windows, details, processes };
}

test('launcherAndTwinAccounts: twin instances without alias evidence are ambiguous and bind nothing', async () => {
  const { device, windows, details, processes } = twinAccounts();
  const discovery = createTargetDiscovery({
    device,
    windows,
    windowDetails: async (hwnd) => details.get(hwnd) ?? null,
    processes,
    gameProfileRef: GAME_REF,
    allowedExecutables: [],
    randomId: (() => {
      let next = 0;
      return () => `tgt_test_${++next}`;
    })(),
  });
  const intent: Intent = { goal: 'open the game', appHint: 'slay' };

  const resolution = await discovery.discoverTargets(intent, SIGNAL);

  assert.equal(resolution.status, 'ambiguous');
  assert.equal(resolution.selected, undefined, 'ambiguity must never select candidates[0]');
  assert.equal(resolution.candidates.length, 2);
  assert.equal(device.bindCalls.length, 0, 'discovery must not bind when ambiguous');
  assert.equal(resolution.candidates[0]?.pid, undefined, 'raw pid must not be exposed');
  assert.equal(resolution.candidates[0]?.hwndHex, undefined, 'raw hwnd must not be exposed');
  assert.equal(resolution.candidates[0]?.executable, undefined);
  assert.match(resolution.candidates[0]?.id ?? '', /^tgt_test_/);
  assert.equal(resolution.source, 'window');
});

function guiAccounts() {
  const { device, windows, details, processes } = twinAccounts();
  const work = windows[1]!;
  for (const window of windows) {
    details.set(window.hwndHex, {
      ...details.get(window.hwndHex),
      ...window,
      executablePath: 'C:\\Games\\SlayTheSpire2.exe',
    });
  }
  const changeDetail = (changes: Partial<WindowDetail>) => {
    details.set(work.hwndHex, { ...details.get(work.hwndHex)!, ...changes });
  };
  const make = () =>
    new TargetDiscovery({
      device,
      windows,
      processes,
      gameProfileRef: GAME_REF,
      retainGuiWindowIdentity: true,
      windowDetails: async (hwnd) => details.get(hwnd) ?? null,
    });
  return { device, work, changeDetail, make };
}

async function discoverWorkAccount(discovery: TargetDiscovery): Promise<string> {
  const resolution = await discovery.discoverTargets(
    { goal: 'continue', appHint: 'slay', accountAlias: 'B' },
    SIGNAL,
  );
  assert.ok(resolution.selected);
  return resolution.selected.id;
}

test('continuing a GUI session reclaims an unchanged window after a prior resize', async () => {
  const { device, work, changeDetail, make } = guiAccounts();
  const first = make();
  await discoverWorkAccount(first);
  work.clientArea = { width: 1280, height: 720 };
  changeDetail({ clientArea: work.clientArea });
  const claimed = await first.claimTarget(await discoverWorkAccount(first), SIGNAL);
  assert.ok(claimed.windowKey.generation > 0);
  assert.ok(claimed.guiIdentity);

  const next = make();
  const target = await next.reidentifyWindow(claimed.guiIdentity, SIGNAL);
  assert.ok(target);
  const reclaimed = await next.claimTarget(target, SIGNAL);
  assert.equal(reclaimed.binding.hwndHex, work.hwndHex);
  assert.deepEqual(device.bindCalls, [work.hwndHex, work.hwndHex]);
  assert.equal(device.screenshotCalls, 0);
});

const changedWindowFacts: { name: string; changes: Partial<WindowDetail> }[] = [
  { name: 'client size', changes: { clientArea: { width: 1280, height: 720 } } },
  { name: 'DPI', changes: { dpi: 120 } },
  { name: 'class', changes: { className: 'DifferentClass' } },
  { name: 'process name', changes: { processName: 'different.exe' } },
  { name: 'process start', changes: { processStartedAt: '2026-12-24T12:00:00.000Z' } },
  { name: 'executable path', changes: { executablePath: 'C:\\Other\\SlayTheSpire2.exe' } },
  { name: 'desktop', changes: { desktopId: 'session-2:Default' } },
];

for (const { name, changes } of changedWindowFacts) {
  test(`continuing a GUI session refuses a window with changed ${name}`, async () => {
    const { device, work, changeDetail, make } = guiAccounts();
    const first = make();
    const { guiIdentity } = await first.claimTarget(await discoverWorkAccount(first), SIGNAL);
    assert.ok(guiIdentity);
    changeDetail(changes);
    assert.equal(await make().reidentifyWindow(guiIdentity, SIGNAL), undefined);
    assert.deepEqual(device.bindCalls, [work.hwndHex]);
  });
}

test('continuing a GUI session cannot use a stale enumerated title as account evidence', async () => {
  const { device, work, changeDetail, make } = guiAccounts();
  const first = make();
  const { guiIdentity } = await first.claimTarget(await discoverWorkAccount(first), SIGNAL);
  assert.ok(guiIdentity);
  changeDetail({ title: 'Slay the Spire 2 - Practice A' });
  assert.equal(await make().reidentifyWindow(guiIdentity, SIGNAL), undefined);
  assert.deepEqual(device.bindCalls, [work.hwndHex]);
});

for (const timing of ['before', 'during'] as const) {
  test(`continuing a GUI session rejects an account switch ${timing} bind`, async () => {
    const { device, work, changeDetail, make } = guiAccounts();
    const first = make();
    const { guiIdentity } = await first.claimTarget(await discoverWorkAccount(first), SIGNAL);
    assert.ok(guiIdentity);
    const next = make();
    const target = await next.reidentifyWindow(guiIdentity, SIGNAL);
    assert.ok(target);
    if (timing === 'before') {
      // The authoritative label contradicts the otherwise matching title.
      changeDetail({ accountLabel: 'A' });
    } else {
      const bind = device.bind.bind(device);
      device.bind = async (request) => {
        const binding = await bind(request);
        changeDetail({ title: 'Slay the Spire 2 - Practice A' });
        return binding;
      };
    }
    await assert.rejects(
      next.claimTarget(target, SIGNAL),
      (error: unknown) =>
        error instanceof CapyAgentError && error.code === ERROR.DEVICE_BINDING_MISMATCH,
    );
    assert.deepEqual(
      device.bindCalls,
      timing === 'before' ? [work.hwndHex] : [work.hwndHex, work.hwndHex],
    );
    assert.equal(device.screenshotCalls, 0);
  });
}

test('launcherAndTwinAccounts: authorized account B wins and account A receives zero binds', async () => {
  const { device, windows, details, processes } = twinAccounts();
  const discovery = new TargetDiscovery({
    device,
    windows,
    windowDetails: async (hwnd) => details.get(hwnd) ?? null,
    processes,
    gameProfileRef: GAME_REF,
    randomId: (() => {
      let next = 0;
      return () => `tgt_twin_${++next}`;
    })(),
  });
  const intent: Intent = {
    goal: 'continue the work account',
    appHint: 'slay',
    accountAlias: 'B',
  };

  const resolution = await discovery.discoverTargets(intent, SIGNAL);
  assert.equal(resolution.status, 'resolved');
  assert.equal(resolution.selected?.id, resolution.candidates[0]?.id);
  assert.equal(resolution.candidates.length, 1);
  assert.equal(resolution.source, 'window');
  assert.match(resolution.selectionReason ?? '', /alias B/);
  assert.equal(device.bindCalls.length, 0, 'resolution itself must not bind before claim');

  const targetId = resolution.selected?.id;
  assert.ok(targetId !== undefined);
  const claimed = await discovery.claimTarget(targetId, SIGNAL);
  assert.equal(claimed.binding.hwndHex, windows[1]!.hwndHex);
  assert.equal(claimed.binding.pid, 5252);
  assert.equal(claimed.windowKey.pid, 5252);
  assert.equal(claimed.windowKey.accountScope, 'b');
  assert.equal(claimed.windowKey.generation, 0);
  assert.deepEqual(device.bindCalls, [windows[1]!.hwndHex]);
  assert.equal(
    device.bindsByHwnd[windows[0]!.hwndHex] ?? 0,
    0,
    'account A must receive zero binds',
  );
  assert.equal(device.bindsByHwnd[windows[1]!.hwndHex], 1);
});

test('launcherAndTwinAccounts: shortcut-only twin accounts resolve by account semantics and launch exact args', async () => {
  const shortcuts: ShortcutFact[] = [
    {
      name: 'Slay the Spire 2 - Practice A',
      source: 'desktop',
      targetPath: 'C:\\Games\\Slay\\SlayTheSpire2.exe',
      arguments: '--account A --mode practice',
      workingDirectory: 'C:\\Games\\Slay',
      publisher: 'Mega Crit',
    },
    {
      name: 'Slay the Spire 2 - Work B',
      source: 'desktop',
      targetPath: 'C:\\Games\\Slay\\SlayTheSpire2.exe',
      arguments: '--account B --mode ranked',
      workingDirectory: 'C:\\Games\\Slay',
      publisher: 'Mega Crit',
    },
  ];
  const device = new FakeTargetDevice();
  const host = new FakeTargetHost();
  const clock = manualClock();
  const discovery = createTargetDiscovery({
    device,
    host,
    windows: () => device.windows,
    windowDetails: async (hwnd) => device.details.get(hwnd) ?? null,
    processes: () => [],
    shortcuts,
    gameProfileRef: GAME_REF,
    allowedExecutables: ['C:\\Games\\Slay\\SlayTheSpire2.exe'],
    clock,
    randomId: (() => {
      let next = 0;
      return () => `tgt_shortcut_${++next}`;
    })(),
  });

  const ambiguous = await discovery.discoverTargets(
    { goal: 'play the game', appHint: 'slay' },
    SIGNAL,
  );
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.selected, undefined);
  assert.equal(ambiguous.candidates.length, 2);
  assert.equal(ambiguous.source, 'shortcut');

  const resolved = await discovery.discoverTargets(
    { goal: 'play ranked', appHint: 'slay', accountAlias: 'B' },
    SIGNAL,
  );
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.selected?.kind, 'executable');
  assert.equal(resolved.selected?.executable, undefined, 'resolved path stays in main process');
  assert.equal(resolved.launchEffect?.executableName, 'SlayTheSpire2.exe');
  assert.match(resolved.launchEffect?.argumentsSummary ?? '', /--account B/);
  assert.equal(resolved.launchEffect?.publisher, 'Mega Crit');
  const targetId = resolved.selected?.id;
  assert.ok(targetId !== undefined);

  let confirmed:
    | { executable: string; args: readonly string[]; cwd?: string; digest: string }
    | undefined;
  host.onLaunch = (args) => {
    assert.equal(args.executable, 'C:\\Games\\Slay\\SlayTheSpire2.exe');
    assert.deepEqual(args.args, ['--account', 'B', '--mode', 'ranked']);
    assert.equal(args.cwd, 'C:\\Games\\Slay');
    const newWindow = windowSummary('0x000000000000CCCC', 7001, {
      title: 'Slay the Spire 2 - Work B',
    });
    device.windows = [newWindow];
    device.details.set(newWindow.hwndHex, {
      pid: 7001,
      processStartedAt: '2026-12-23T00:05:00.000Z',
      desktopId: 'session-1:Default',
    });
    return { pid: 7001, executable: args.executable };
  };
  const acquired = await discovery.acquire(
    targetId,
    {
      host,
      confirmLaunch: async (info) => {
        confirmed = {
          executable: info.executable,
          args: info.args,
          ...(info.cwd === undefined ? {} : { cwd: info.cwd }),
          digest: info.digest,
        };
        return true;
      },
      clock,
      sleep: async (ms) => clock.advance(ms),
      timeoutMs: 2_000,
      pollIntervalMs: 500,
    },
    SIGNAL,
  );

  assert.ok(confirmed !== undefined, 'unstarted target launch must be presented for authorization');
  assert.equal(confirmed.executable, 'C:\\Games\\Slay\\SlayTheSpire2.exe');
  assert.deepEqual([...confirmed.args], ['--account', 'B', '--mode', 'ranked']);
  assert.equal(confirmed.cwd, 'C:\\Games\\Slay');
  assert.match(confirmed.digest, /^[0-9a-f]{64}$/);
  assert.equal(host.launches.length, 1);
  assert.equal(acquired.launched, true);
  assert.equal(acquired.source, 'launcher');
  assert.equal(acquired.binding.pid, 7001);
  assert.equal(acquired.binding.hwndHex, '0x000000000000CCCC');
  assert.equal(acquired.windowKey.pid, 7001);
  assert.equal(acquired.windowKey.accountScope, 'b');
  assert.deepEqual(device.bindCalls, ['0x000000000000CCCC']);
});

test('launcherAndTwinAccounts: launcher exit derives the child window and never binds stale same-name window', async () => {
  const shortcut: ShortcutFact = {
    name: 'Slay the Spire 2 Launcher',
    source: 'start_menu',
    targetPath: 'C:\\Games\\Slay\\launcher.exe',
    arguments: '--profile B',
    workingDirectory: 'C:\\Games\\Slay',
  };
  const stale = windowSummary('0x0000000000000BAD', 1111, {
    title: 'Slay the Spire 2 - old',
  });
  const childWindow = windowSummary('0x000000000000C001', 8001, {
    title: 'Slay the Spire 2 - Work B',
  });
  const device = new FakeTargetDevice({ windows: [] });
  const host = new FakeTargetHost();
  const clock = manualClock();
  const processes: ProcessSnapshot[] = [];
  const discovery = new TargetDiscovery({
    device,
    host,
    windows: () => device.windows,
    windowDetails: async (hwnd) => device.details.get(hwnd) ?? null,
    processes: () => processes,
    shortcuts: [shortcut],
    gameProfileRef: GAME_REF,
    allowedExecutables: ['C:\\Games\\Slay\\launcher.exe'],
    clock,
  });
  const resolved = await discovery.discoverTargets(
    { goal: 'launch game', appHint: 'Slay the Spire 2', accountAlias: 'B' },
    SIGNAL,
  );
  assert.equal(resolved.status, 'resolved');
  const targetId = resolved.selected?.id;
  assert.ok(targetId !== undefined);

  // A stale same-name window appears before launch and must stay excluded.
  device.windows = [stale];
  device.details.set(stale.hwndHex, {
    pid: 1111,
    processStartedAt: '2026-12-20T00:00:00.000Z',
  });
  host.onLaunch = () => {
    // Launcher PID 9000 is already gone; child PID 8001 references it as parent.
    device.windows = [stale, childWindow];
    device.details.set(childWindow.hwndHex, {
      pid: 8001,
      processStartedAt: '2026-12-23T00:10:00.000Z',
      desktopId: 'session-1:Default',
    });
    processes.push({
      pid: 8001,
      parentPid: 9000,
      processName: 'SlayTheSpire2.exe',
      startedAt: '2026-12-23T00:10:00.000Z',
    });
    return { pid: 9000, executable: 'C:\\Games\\Slay\\launcher.exe' };
  };
  const acquired = await discovery.acquire(
    targetId,
    { host, clock, sleep: async (ms) => clock.advance(ms), timeoutMs: 2_000, pollIntervalMs: 500 },
    SIGNAL,
  );
  assert.equal(acquired.launched, true);
  assert.equal(acquired.binding.pid, 8001);
  assert.equal(acquired.binding.hwndHex, childWindow.hwndHex);
  assert.equal(
    device.bindsByHwnd[stale.hwndHex] ?? 0,
    0,
    'stale same-name window must not be bound',
  );
  assert.equal(device.bindsByHwnd[childWindow.hwndHex], 1);
});

test('launcherAndTwinAccounts: reused PID with changed start time is accepted as a new instance', async () => {
  const shortcut: ShortcutFact = {
    name: 'Slay Game',
    source: 'desktop',
    targetPath: 'C:\\Games\\Slay\\SlayTheSpire2.exe',
    arguments: '--account B',
  };
  const oldWindow = windowSummary('0x0000000000001111', 4242, { title: 'old instance' });
  const newWindow = windowSummary('0x0000000000002222', 4242, { title: 'new instance B' });
  const device = new FakeTargetDevice({ windows: [] });
  const host = new FakeTargetHost();
  const clock = manualClock();
  const processes: ProcessSnapshot[] = [];
  const discovery = new TargetDiscovery({
    device,
    host,
    windows: () => device.windows,
    windowDetails: async (hwnd) => device.details.get(hwnd) ?? null,
    processes: () => processes,
    shortcuts: [shortcut],
    gameProfileRef: GAME_REF,
    allowedExecutables: ['C:\\Games\\Slay\\SlayTheSpire2.exe'],
    clock,
  });
  const resolved = await discovery.discoverTargets(
    { goal: 'open game', appHint: 'slay', accountAlias: 'B' },
    SIGNAL,
  );
  const targetId = resolved.selected?.id;
  assert.ok(targetId !== undefined);
  device.windows = [oldWindow];
  device.details.set(oldWindow.hwndHex, {
    pid: 4242,
    processStartedAt: '2026-12-23T00:00:00.000Z',
    desktopId: 'session-1:Default',
  });
  processes.push({
    pid: 4242,
    processName: 'SlayTheSpire2.exe',
    startedAt: '2026-12-23T00:00:00.000Z',
  });
  host.onLaunch = () => {
    device.windows = [newWindow];
    device.details.set(newWindow.hwndHex, {
      pid: 4242,
      processStartedAt: '2026-12-23T01:00:00.000Z',
      desktopId: 'session-1:Default',
    });
    processes.splice(0, processes.length, {
      pid: 4242,
      processName: 'SlayTheSpire2.exe',
      startedAt: '2026-12-23T01:00:00.000Z',
    });
    return { pid: 4242, executable: 'C:\\Games\\Slay\\SlayTheSpire2.exe' };
  };
  const acquired = await discovery.acquire(
    targetId,
    { host, clock, sleep: async (ms) => clock.advance(ms), timeoutMs: 2_000, pollIntervalMs: 500 },
    SIGNAL,
  );
  assert.equal(acquired.binding.pid, 4242);
  assert.equal(acquired.binding.hwndHex, newWindow.hwndHex);
  assert.equal(acquired.windowKey.processStartedAt, '2026-12-23T01:00:00.000Z');
  assert.equal(device.bindsByHwnd[oldWindow.hwndHex] ?? 0, 0);
});

test('launcherAndTwinAccounts: window recreation/account/environment changes bump generation', () => {
  const registry = new WindowKeyRegistry();
  const base = {
    desktopId: 'session-1:Default',
    pid: 4242,
    processStartedAt: '2026-12-23T00:00:00.000Z',
    hwndHex: '0x000000000000AAAA',
    accountScope: 'b',
    bindingEnv: { width: 1920, height: 1080, className: 'UnityWndClass' },
  };
  const first = registry.keyFor(base);
  const repeated = registry.keyFor(base);
  assert.equal(first.generation, 0);
  assert.equal(windowKeysEqual(first, repeated), true);

  const envChanged = registry.keyFor({
    ...base,
    bindingEnv: { width: 1280, height: 720, className: 'UnityWndClass' },
  });
  assert.equal(envChanged.generation, 1);
  assert.equal(windowKeysEqual(first, envChanged), false);

  const subjectChanged = registry.keyFor({
    ...base,
    processStartedAt: '2026-12-23T01:00:00.000Z',
    bindingEnv: { width: 1280, height: 720, className: 'UnityWndClass' },
  });
  assert.equal(subjectChanged.generation, 2);
  assert.equal(registry.isCurrent(first), false);
  assert.equal(registry.isCurrent(subjectChanged), true);

  registry.retire({ desktopId: base.desktopId, hwndHex: base.hwndHex });
  const recreated = registry.keyFor({
    desktopId: 'session-1:Default',
    pid: 4242,
    processStartedAt: '2026-12-23T01:00:00.000Z',
    hwndHex: '0x000000000000AAAA',
    accountScope: 'b',
    bindingEnv: { width: 1280, height: 720, className: 'UnityWndClass' },
  });
  assert.equal(recreated.generation, 3);
  assert.equal(windowKeysEqual(subjectChanged, recreated), false);
});

test('launcherAndTwinAccounts: launch timeout is bounded and leaves stale targets unbound', async () => {
  const shortcut: ShortcutFact = {
    name: 'Slay Game',
    source: 'desktop',
    targetPath: 'C:\\Games\\Slay\\SlayTheSpire2.exe',
  };
  const stale = windowSummary('0x000000000000DEAD', 1111, { title: 'old game' });
  const device = new FakeTargetDevice({ windows: [] });
  const host = new FakeTargetHost();
  const clock = manualClock();
  const discovery = createTargetDiscovery({
    device,
    host,
    windows: () => device.windows,
    processes: [],
    shortcuts: [shortcut],
    gameProfileRef: GAME_REF,
    allowedExecutables: ['C:\\Games\\Slay\\SlayTheSpire2.exe'],
    clock,
  });
  const resolved = await discovery.discoverTargets({ goal: 'open game', appHint: 'slay' }, SIGNAL);
  const targetId = resolved.selected?.id;
  assert.ok(targetId !== undefined);
  device.windows = [stale];
  host.onLaunch = () => ({ pid: 9999, executable: 'C:\\Games\\Slay\\SlayTheSpire2.exe' });

  await assert.rejects(
    discovery.acquire(
      targetId,
      {
        host,
        clock,
        sleep: async (ms) => clock.advance(ms),
        timeoutMs: 1_000,
        pollIntervalMs: 500,
      },
      SIGNAL,
    ),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND,
  );
  assert.equal(device.bindCalls.length, 0);
  assert.equal(host.launches.length, 1);
  assert.ok(clock.now() >= Date.UTC(2026, 11, 23, 0, 0, 0) + 1_000);
});

test('claim fails closed when the window changes between resolution and claim', async () => {
  const { device, windows } = twinAccounts();
  const discovery = new TargetDiscovery({
    device,
    windows,
    windowDetails: async (hwnd) => {
      const detail = device.details.get(hwnd);
      return detail ?? null;
    },
    processes: [
      { pid: 4242, processName: 'SlayTheSpire2.exe', startedAt: '2026-12-22T10:00:00.000Z' },
      { pid: 5252, processName: 'SlayTheSpire2.exe', startedAt: '2026-12-22T11:00:00.000Z' },
    ],
    gameProfileRef: GAME_REF,
  });
  const resolved = await discovery.discoverTargets(
    { goal: 'work account', appHint: 'slay', accountAlias: 'B' },
    SIGNAL,
  );
  const targetId = resolved.selected?.id;
  assert.ok(targetId !== undefined);
  // PID is reused before bind; identity must not match the resolved target.
  device.details.set(windows[1]!.hwndHex, {
    pid: 5252,
    processStartedAt: '2026-12-23T12:00:00.000Z',
    desktopId: 'session-1:Default',
  });
  await assert.rejects(
    discovery.claimTarget(targetId, SIGNAL),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.DEVICE_BINDING_MISMATCH,
  );
  assert.equal(device.bindCalls.length, 0, 'identity is rechecked before bind');
});

test('claimed window probe honesty: capture/input states are distinct and defaults cannot verify', async () => {
  const window = windowSummary('0x000000000000AAAA', 4242);
  const detail: WindowDetail = {
    pid: 4242,
    processStartedAt: '2026-12-23T00:00:00.000Z',
    desktopId: 'session-1:Default',
  };
  const binding = await new FakeTargetDevice({
    windows: [window],
    details: new Map([[window.hwndHex, detail]]),
  }).bind({ gameProfileRef: GAME_REF, hwndHex: window.hwndHex });

  const failedDevice = new FakeTargetDevice({
    windows: [window],
    screenshotError: new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'black frame'),
  });
  const failed = await assessClaimedWindow({ device: failedDevice, binding });
  assert.equal(failed.capture.status, 'unsupported');
  assert.equal(failed.input.status, 'unknown');
  assert.throws(
    () =>
      probeOutcomeForClaimedWindow({
        device: failedDevice,
        binding,
        gameProfileRef: GAME_REF,
        assessment: failed,
        environment: {
          hostIntegrity: 'medium',
          gameIntegrity: 'medium',
          displayHandleResolution: 'matched',
          contentProtected: false,
        },
        nowIso: '2026-12-23T00:00:00.000Z',
      }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.DEVICE_CAPTURE_FAILED,
  );

  const capturingDevice = new FakeTargetDevice({
    windows: [window],
    screenshotSize: { width: 1280, height: 720 },
  });
  const captureOnly = await assessClaimedWindow({ device: capturingDevice, binding });
  assert.equal(captureOnly.capture.status, 'verified');
  assert.equal(captureOnly.capture.mode, 'frame_pool');
  assert.equal(captureOnly.capture.frameWidth, 1280);
  assert.equal(captureOnly.capture.frameHeight, 720);
  assert.equal(captureOnly.input.status, 'unknown');
  assert.throws(
    () =>
      probeOutcomeForClaimedWindow({
        device: capturingDevice,
        binding,
        gameProfileRef: GAME_REF,
        assessment: captureOnly,
        environment: {
          hostIntegrity: 'medium',
          gameIntegrity: 'medium',
          displayHandleResolution: 'matched',
          contentProtected: false,
        },
        nowIso: '2026-12-23T00:00:00.000Z',
      }),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.ENVIRONMENT_UNSUPPORTED,
  );

  const measured: InputProbeResult = {
    status: 'verified',
    inputMode: 'foreground',
    keyMode: 'post_message',
    captureMode: 'frame_pool',
    cacheHit: false,
    cacheKeyHash: 'b'.repeat(64),
    anchoredTouch: 'disabled',
    attempts: [],
    decidedAt: '2026-12-23T00:00:00.000Z',
  };
  const verified = await assessClaimedWindow({
    device: capturingDevice,
    binding,
    inputProbeResult: measured,
  });
  const probe = probeOutcomeForClaimedWindow({
    device: capturingDevice,
    binding,
    gameProfileRef: GAME_REF,
    assessment: verified,
    environment: {
      hostIntegrity: 'high',
      gameIntegrity: 'medium',
      displayHandleResolution: 'matched',
      contentProtected: false,
    },
    nowIso: '2026-12-23T00:00:00.000Z',
  });
  assert.equal(probe.inputMode, 'foreground');
  assert.equal(probe.captureMode, 'frame_pool');
  assert.deepEqual(probe.envFingerprint.screenshotSpace, { width: 1280, height: 720 });
  assert.deepEqual(probe.envFingerprint.clientArea, binding.clientArea);
  assert.ok('windowsBuild' in probe.envFingerprint);
  assert.equal(probe.envFingerprint.hostIntegrity, 'high');
  assert.equal(probe.envFingerprint.gameIntegrity, 'medium');
  assert.equal(probe.evidenceRefs.length, 1);
});

test('shortcut parsing uses Shell COM fields as data and never executes shortcut content', () => {
  const script = buildShortcutScript(
    [
      { path: 'C:\\Users\\me\\Desktop', source: 'desktop' },
      { path: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs', source: 'start_menu' },
    ],
    50,
  );
  assert.match(script, /Shell\.Application/);
  assert.match(script, /GetLink/);
  assert.match(script, /ExtendedProperty\('System\.CompanyName'\)/);
  assert.doesNotMatch(script, /Start-Process|Invoke-Item|cmd\.exe|&\s*\$link/);

  const parsed = parseShortcutOutput(
    [
      'noise',
      JSON.stringify([
        {
          name: 'Game B',
          source: 'desktop',
          targetPath: 'C:\\Games\\Game.exe',
          arguments: '--account B "name with space"',
          workingDirectory: 'C:\\Games',
          publisher: 'Example Studio',
          description: 'Game shortcut',
        },
      ]),
    ].join('\n'),
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.name, 'Game B');
  assert.equal(parsed[0]?.publisher, 'Example Studio');
  assert.equal(parsed[0]?.source, 'desktop');
  assert.deepEqual(parseShortcutArguments(parsed[0]?.arguments ?? ''), [
    '--account',
    'B',
    'name with space',
  ]);
});

test('discoverShortcuts uses the Windows Shell parser and respects malformed/timeout output', async () => {
  let scriptSeen = '';
  const shortcuts = await discoverShortcuts({
    platform: 'win32',
    roots: [{ path: 'C:\\Users\\me\\Desktop', source: 'desktop' }],
    runPowerShell: async (script) => {
      scriptSeen = script;
      return {
        exitCode: 0,
        timedOut: false,
        stderr: '',
        stdout: JSON.stringify({
          name: 'Game',
          source: 'desktop',
          targetPath: 'C:\\Games\\Game.exe',
          arguments: '',
          workingDirectory: '',
          publisher: null,
          description: '',
        }),
      };
    },
  });
  assert.equal(shortcuts.length, 1);
  assert.equal(shortcuts[0]?.name, 'Game');
  assert.match(scriptSeen, /Shell\.Application/);

  const timedOut = await discoverShortcuts({
    platform: 'win32',
    roots: [{ path: 'C:\\Users\\me\\Desktop', source: 'desktop' }],
    runPowerShell: async () => ({
      exitCode: null,
      timedOut: true,
      stderr: '',
      stdout: '',
    }),
  });
  assert.deepEqual(timedOut, []);
  assert.deepEqual(await discoverShortcuts({ platform: 'linux', roots: [] }), []);
});
