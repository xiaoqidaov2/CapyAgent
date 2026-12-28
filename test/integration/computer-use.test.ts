import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { composeRun } from '../../src/app/compose-run.js';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { DesktopCoordinator } from '../../src/app/desktop-coordinator.js';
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
import type { RunEvent } from '../../src/contracts/run.js';
import type { Assertion } from '../../src/contracts/workflow.js';
import type { Clock } from '../../src/core/loop/ports.js';

/**
 * T12 `oneRunCrossesPlanes`: one run resolves a shortcut via process evidence,
 * gets an approved launch, binds and leases the window, reads OCR, sends input,
 * verifies a desktop assertion, writes a workspace report and finishes verified.
 * The same lazy factory starts the device exactly once.
 */

const WORKSPACE_WINDOW_START = '2026-12-23T00:00:00.000Z';
const BASE_MS = Date.parse('2026-12-23T00:00:00.000Z');
const EXE = 'C:/mock/MockApp.exe';
const HWND = '0x1001';
const PID = 4242;

const SETTINGS_POST: Assertion = {
  kind: 'ocr',
  mode: 'contains',
  text: 'Settings',
  region: { x: 0, y: 0, width: 1, height: 1 },
  threshold: 0.6,
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const CAPABILITIES: DeviceCapabilities = {
  platform: 'windows',
  captureModes: ['frame_pool'],
  inputModes: ['post_message'],
  anchoredTouchAvailability: 'unavailable',
  maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
  piVersion: '1.8.0',
  binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
  windowsBuild: '10.0.26200',
};

class CrossDevice implements DevicePort {
  screen = 'Launcher';
  visible = false;
  dispatchCalls = 0;
  bindCount = 0;
  private bound = false;
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  capabilities(): DeviceCapabilities {
    return CAPABILITIES;
  }

  summary(): WindowSummary {
    return {
      hwndHex: HWND,
      pid: PID,
      title: 'Mock App',
      className: 'MockWindow',
      processName: 'MockApp.exe',
      clientArea: { width: 960, height: 720 },
      dpi: 96,
      minimized: false,
    };
  }

  async listWindows(_filter: WindowFilter): Promise<WindowSummary[]> {
    return this.visible ? [this.summary()] : [];
  }

  async bind(target: WindowTarget): Promise<WindowBinding> {
    if (!this.visible || target.hwndHex.toLowerCase() !== HWND.toLowerCase()) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'target window does not exist');
    }
    this.bindCount += 1;
    this.bound = true;
    return {
      bindingId: `cross-binding-${this.bindCount}`,
      hwndHex: HWND,
      pid: PID,
      processStartedAt: WORKSPACE_WINDOW_START,
      title: 'Mock App',
      className: 'MockWindow',
      processName: 'MockApp.exe',
      clientArea: { width: 960, height: 720 },
      dpi: 96,
      windowMode: 'windowed',
      minimized: false,
      boundAt: iso(this.clock.now()),
    };
  }

  private frame(): Frame {
    if (!this.bound || !this.visible) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, 'window is not bound');
    }
    const bytes = Buffer.from(`screen:${this.screen}`, 'utf8');
    return {
      data: new Uint8Array(bytes),
      mime: 'image/png',
      width: 960,
      height: 720,
      space: 'screenshot',
      mode: 'frame_pool',
      capturedAt: iso(this.clock.now()),
      captureMs: 1,
      contentHash: sha(bytes.toString('utf8')),
    };
  }

  async screenshot(_opts?: ScreenshotOptions): Promise<Frame> {
    return this.frame();
  }

  async screenshotStable(_opts?: StableScreenshotOptions): Promise<StableFrame> {
    return { ...this.frame(), stable: true, observedChange: false, polls: 1, elapsedMs: 0 };
  }

  private sent(): InputDispatchResult {
    return {
      mode: 'post_message',
      dispatched: true,
      outcome: 'sent',
      at: iso(this.clock.now()),
      dispatchMs: 1,
    };
  }

  async click(_point: { x: number; y: number }, _opts: InputOptions): Promise<InputDispatchResult> {
    this.dispatchCalls += 1;
    this.screen = 'Settings';
    return this.sent();
  }

  async drag(
    _from: { x: number; y: number },
    _to: { x: number; y: number },
    _opts: DragOptions,
  ): Promise<InputDispatchResult> {
    this.dispatchCalls += 1;
    return this.sent();
  }

  async key(_keys: string[], _opts: InputOptions): Promise<InputDispatchResult> {
    this.dispatchCalls += 1;
    return this.sent();
  }

  async wait(_ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) throw signal.reason;
  }

  async queryWindowState(): Promise<WindowState> {
    if (!this.visible) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, 'window lost');
    }
    return {
      windowExists: true,
      minimized: false,
      foregroundHwndHex: HWND,
      topmost: false,
      zOrderKey: '1',
      layered: false,
      opacity: null,
      cursor: { x: 0, y: 0 },
      clientArea: { width: 960, height: 720 },
      dpi: 96,
      sampledAt: iso(this.clock.now()),
    };
  }

  async probeInput(_plan: ProbePlan, _signal?: AbortSignal): Promise<InputProbeResult> {
    throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'no probe in this fixture');
  }

  cancel(_reason: string): void {
    // no-op for fixture
  }
}

function makeHost(
  device: CrossDevice,
  workspace: string,
): {
  host: {
    launch(args: {
      executable: string;
      args?: readonly string[];
    }): Promise<{ pid: number; executable: string }>;
    writeFile(args: { path: string; content: string }): Promise<void>;
  };
  launches(): number;
} {
  let launches = 0;
  return {
    launches: () => launches,
    host: {
      async launch(args) {
        launches += 1;
        assert.equal(args.executable, EXE);
        device.visible = true;
        return { pid: PID, executable: args.executable };
      },
      async writeFile(args) {
        await writeFile(join(workspace, 'report.json'), args.content, 'utf8');
      },
    },
  };
}

async function setup(mode: 'unchanged' | 'changed' | 'without-ocr'): Promise<{
  run: Awaited<ReturnType<typeof composeRun>>;
  device: CrossDevice;
  hostLaunches: () => number;
  workspace: string;
  events: RunEvent[];
  close: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-cross-plane-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  let nowMs = BASE_MS;
  const clock: Clock = { now: () => nowMs };
  const device = new CrossDevice(clock);
  const fakeHost = makeHost(device, workspace);
  const authority = new ConfigAuthority(root, { clock });
  const config = await authority.snapshot(0);
  const events: RunEvent[] = [];
  const owner = { runId: 'run-cross-plane', agentId: 'main' };
  const coordinator = new DesktopCoordinator({
    dbPath: join(root, 'leases.sqlite'),
    clock: () => nowMs,
    isProcessAlive: () => true,
  });
  const controller = new AbortController();
  const run = await composeRun(config, owner, controller.signal, {
    clock,
    events: { emit: (event) => events.push(event) },
    dataRoot: root,
    workspaceRoot: workspace,
    allowedRoots: [workspace],
    coordinator,
    host: fakeHost.host as never,
    deviceFactory: () => device,
    ...(mode === 'without-ocr'
      ? {}
      : {
          recognizer: {
            async recognize() {
              return {
                kind: 'ocr',
                hit: true,
                candidates: [
                  {
                    text: device.screen,
                    score: 0.99,
                    box: { x: 0.2, y: 0.2, width: 0.4, height: 0.2 },
                  },
                ],
              } as never;
            },
          },
        }),
    windows: () => (device.visible ? [device.summary()] : []),
    processes: () =>
      device.visible
        ? [
            {
              pid: PID,
              processName: 'MockApp.exe',
              executablePath: EXE,
              startedAt: WORKSPACE_WINDOW_START,
            },
          ]
        : [],
    shortcuts: [
      {
        name: 'Mock App',
        source: 'start-menu',
        targetPath: EXE,
        arguments: '--profile work',
      },
    ],
    windowDetails: async (hwndHex) =>
      device.visible && hwndHex.toLowerCase() === HWND.toLowerCase()
        ? {
            pid: PID,
            hwndHex: HWND,
            processStartedAt: WORKSPACE_WINDOW_START,
            desktopId: 'desktop:test',
            processName: 'MockApp.exe',
            className: 'MockWindow',
            title: 'Mock App',
            accountLabel: 'work',
          }
        : null,
    allowedExecutables: [EXE],
    confirm: async (prompt) => {
      if (prompt.action.startsWith('launchApp')) return 'approve_once';
      if (prompt.action === 'tap') {
        // Simulate a three-second approval wait; the frame is now older than 2s.
        nowMs += 3_000;
        if (mode !== 'unchanged') device.screen = 'Different Screen';
        return 'approve_once';
      }
      return 'deny';
    },
  });
  return {
    run,
    device,
    hostLaunches: fakeHost.launches,
    workspace,
    events,
    close: async () => {
      await run.dispose();
      await coordinator.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('local verification cannot capture a released lease even if the device remains bound', async () => {
  const ctx = await setup('unchanged');
  try {
    const { selectedTargetId } = await ctx.run.tools.discoverTargets({
      goal: 'open Mock App',
      appHint: 'Mock App',
    });
    assert.ok(selectedTargetId);
    const { leaseId } = await ctx.run.tools.acquireWindow({
      targetId: selectedTargetId,
      mode: 'read',
    });
    const frame = await ctx.run.tools.captureForVerification(leaseId, ctx.run.signal);
    assert.equal(frame.contentHash, sha('screen:Launcher'));
    await ctx.run.tools.releaseWindow({ leaseId });
    await assert.rejects(ctx.run.tools.captureForVerification(leaseId, ctx.run.signal), {
      code: ERROR.DEVICE_BINDING_MISMATCH,
    });
  } finally {
    await ctx.close();
  }
});

test('oneRunCrossesPlanes: shortcut launch, bind, OCR, input, assertion and report in one run', async () => {
  const ctx = await setup('unchanged');
  try {
    const discovery = await ctx.run.tools.discoverTargets({
      goal: 'open the settings screen of Mock App',
      appHint: 'Mock App',
    });
    assert.equal(discovery.status, 'resolved');
    assert.equal(discovery.targets.length, 1);
    const targetId = discovery.selectedTargetId;
    assert.ok(targetId);
    // The model-visible reference never carries PID/HWND/process-start identity.
    const targetJson = JSON.stringify(discovery);
    assert.equal(targetJson.includes(HWND), false);
    assert.equal(targetJson.includes(String(PID)), false);

    const acquired = await ctx.run.tools.acquireWindow({ targetId, mode: 'write' });
    assert.equal(acquired.launched, true);
    assert.equal(ctx.hostLaunches(), 1);
    assert.equal(acquired.lease.mode, 'write');
    assert.ok(acquired.lease.leaseId.length > 0);
    assert.equal(JSON.stringify(acquired).includes(HWND), false);

    const observed = await ctx.run.tools.observe({ leaseId: acquired.leaseId });
    assert.ok(observed.ocr.some((hit) => hit.text === 'Launcher'));
    assert.ok(observed.observation.expiresAt > observed.observation.capturedAt);

    const dispatched = await ctx.run.tools.dispatch({
      leaseId: acquired.leaseId,
      observation: observed.observation,
      action: { kind: 'tap', point: { x: 0.4, y: 0.3 }, options: { mode: 'post_message' } },
      stepId: 'desktop-tap',
      expectedPost: [SETTINGS_POST],
    });
    // The approval wait moved the clock past the old frame's TTL; the unchanged
    // target refreshed its observation reference and still completed.
    assert.equal(dispatched.dispatched, true);
    assert.equal(dispatched.verified, true);
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.dispatchCount, 1);
    assert.equal(ctx.device.dispatchCalls, 1);

    await ctx.run.host?.writeFile({
      path: join(ctx.workspace, 'report.json'),
      content: JSON.stringify({ runId: ctx.run.runId, verified: dispatched.verified }),
    });
    const report = JSON.parse(await readFile(join(ctx.workspace, 'report.json'), 'utf8')) as {
      runId: string;
      verified: boolean;
    };
    assert.equal(report.verified, true);
    assert.equal(report.runId, ctx.run.runId);

    const rootRuns = new Set<string>([ctx.run.runId, ...ctx.events.map((event) => event.runId)]);
    assert.equal(rootRuns.size, 1);
    assert.equal(ctx.run.deviceStarts, 1);
  } finally {
    await ctx.close();
  }
});

test('without recognition, changed pixels during approval invalidate a Windows input', async () => {
  const ctx = await setup('without-ocr');
  try {
    ctx.device.visible = true;
    const { selectedTargetId } = await ctx.run.tools.discoverTargets({ goal: 'Mock App' });
    assert.ok(selectedTargetId);
    const { leaseId } = await ctx.run.tools.acquireWindow({
      targetId: selectedTargetId,
      mode: 'write',
    });
    const { observation } = await ctx.run.tools.observe({ leaseId });
    const result = await ctx.run.tools.dispatch({
      leaseId,
      observation,
      action: { kind: 'tap', point: { x: 0.4, y: 0.3 }, options: { mode: 'post_message' } },
      stepId: 'stale-tap',
      expectedPost: [],
    });
    assert.equal(result.dispatched, false);
    assert.equal(result.classification, 'stale');
    assert.equal(ctx.device.dispatchCalls, 0);
  } finally {
    await ctx.close();
  }
});

test('changed target during an approval wait invalidates the old grant and dispatches nothing', async () => {
  const ctx = await setup('changed');
  try {
    const discovery = await ctx.run.tools.discoverTargets({
      goal: 'open the settings screen of Mock App',
      appHint: 'Mock App',
    });
    const targetId = discovery.selectedTargetId;
    assert.ok(targetId);
    const acquired = await ctx.run.tools.acquireWindow({ targetId, mode: 'write' });
    const observed = await ctx.run.tools.observe({ leaseId: acquired.leaseId });
    const dispatched = await ctx.run.tools.dispatch({
      leaseId: acquired.leaseId,
      observation: observed.observation,
      action: { kind: 'tap', point: { x: 0.4, y: 0.3 }, options: { mode: 'post_message' } },
      stepId: 'desktop-tap',
      expectedPost: [SETTINGS_POST],
    });
    assert.equal(dispatched.dispatched, false);
    assert.equal(dispatched.verified, false);
    assert.equal(dispatched.dispatchCount, 0);
    assert.equal(dispatched.classification, 'semantically_invalid');
    assert.equal(dispatched.plan.kind, 'replan');
    assert.equal(ctx.device.dispatchCalls, 0);
  } finally {
    await ctx.close();
  }
});
