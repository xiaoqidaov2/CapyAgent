#!/usr/bin/env node
/**
 * G4 延迟测量（Issue #108）。
 *
 * 把一条已发布 Workflow 接到真实设备上复跑 N 次，逐轮记录：
 *   - `durationMs`（trace step，整轮）
 *   - `dispatchMs`（action.dispatched）
 *   - 稳定帧 `elapsedMs` / `polls` / `stable`（verify.completed.frameStability）
 *   - 本轮观察帧与稳定帧的 `captureMs`
 * 另外提供 `frames` 子命令：同一窗口连截 N 帧，报告 captureMs 与稳定帧耗时分布。
 *
 * 用法：
 *   node scripts/accept/latency.mjs prepare --trace <trace.json> --asset-root <dir> \
 *     --workflow-id wf.latency.settings-tour --workflow-name "..." --out <dir>
 *   node scripts/accept/latency.mjs runs --workflow <workflow.json> --hwnd <hex> \
 *     --out <dir> --runs 3 [--reset-x 0.057 --reset-y 0.725]
 *   node scripts/accept/latency.mjs runs --asset-root <dir> --workflow-id <id> \
 *     --version <v> --hwnd <hex> --out <dir> --runs 3
 *   node scripts/accept/latency.mjs publish --asset-root <dir> --workflow-id <id> \
 *     --version <v> --validation <summary.json> --out <dir>
 *   node scripts/accept/latency.mjs frames --hwnd <hex> --out <dir> --count 100
 *
 * 约束（与 accept:rerun 相同）：
 *   - 只走公开 `DevicePort`，不读内存、不注入进程；
 *   - 模型端口是必定 reject 的守卫，复跑任何一次模型调用都算失败；
 *   - 像素断言不经过识别引擎；出现 template/ocr 断言时明确报错，不静默降级。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST = path.join(REPO_ROOT, 'dist', 'src');

function usage() {
  console.error(
    `usage: node scripts/accept/latency.mjs <prepare|runs|publish|frames> [options]\n` +
      `  prepare --trace <json> --asset-root <dir> --workflow-id <id> [--version 1.0.0]\n` +
      `          [--workflow-name <name>] --out <dir>\n` +
      `  runs --workflow <json> | --asset-root <dir> --workflow-id <id> [--version <v>]\n` +
      `       --hwnd <hex> --out <dir> [--runs 3] [--reset-x 0.057 --reset-y 0.725]\n` +
      `  publish --asset-root <dir> --workflow-id <id> --version <v>\n` +
      `          --validation <summary.json> --out <dir>\n` +
      `  frames --hwnd <hex> --out <dir> [--count 100] [--stable-runs 10]`,
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

const load = (relative) => import(pathToFileURL(path.join(DIST, relative)).href);

function fail(message) {
  console.error(`[latency] FAIL — ${message}`);
  process.exit(1);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** 最近秩分位：p50 取中位数（偶数取上中位），p95 取 ceil(0.95n)。 */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (p === 50 && sorted.length % 2 === 0) {
    return Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index]);
}

function describe(values) {
  if (values.length === 0) return { samples: 0 };
  return {
    samples: values.length,
    min: Math.min(...values),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
    mean: Math.round(values.reduce((sum, value) => sum + value, 0) / values.length),
  };
}

function gameProfile() {
  const profile = readJson(path.join(REPO_ROOT, 'docs', 'g0-evidence', 'game-profile.json'));
  return {
    profile,
    ref: { id: profile.id, version: profile.version, contentHash: profile.contentHash },
  };
}

const recognizer = {
  async recognize(request) {
    throw new Error(
      `latency harness only supports pixel assertions; got a ${request.kind} request`,
    );
  },
};

const WINDOWED_WAIT = 1500;

/* ------------------------------------------------------------------ device */

async function openDevice({ hwnd, outDir }) {
  const [{ WindowsDevice }, { FileFrameStore }, { createAssertionEvaluator }] = await Promise.all([
    load('device/windows/windows-device.js'),
    load('core/trace/frame-store.js'),
    load('core/verify/assertions.js'),
  ]);
  const { profile, ref } = gameProfile();
  const device = new WindowsDevice({});
  await device.bind({ gameProfileRef: ref, hwndHex: hwnd });

  const frames = new FileFrameStore(path.join(outDir, 'frames'));
  const clock = { now: () => Date.now() };
  const assertions = createAssertionEvaluator({ recognizer, clock });

  // 截图/稳定帧埋点：只读公开返回值，不改设备行为。
  const captures = [];
  let stableDepth = 0;
  let stableFrames = [];
  let captureSeq = 0;
  let lastObserve;
  let lastStable;

  const originalScreenshot = device.screenshot.bind(device);
  device.screenshot = async (opts) => {
    const started = Date.now();
    const frame = await originalScreenshot(opts);
    const record = {
      seq: ++captureSeq,
      at: Date.now(),
      wallMs: Date.now() - started,
      captureMs: frame.captureMs,
      phase: stableDepth > 0 ? 'stable' : 'observe',
      hash: frame.contentHash.slice(0, 12),
    };
    captures.push(record);
    if (stableDepth > 0) stableFrames.push(record);
    else lastObserve = record;
    return frame;
  };
  const originalStable = device.screenshotStable.bind(device);
  device.screenshotStable = async (opts) => {
    stableDepth += 1;
    stableFrames = [];
    try {
      const frame = await originalStable(opts);
      const last = stableFrames.at(-1);
      lastStable = {
        stable: frame.stable,
        observedChange: frame.observedChange,
        polls: frame.polls,
        elapsedMs: frame.elapsedMs,
        captureMs: last?.captureMs ?? frame.captureMs,
        captureCount: stableFrames.length,
        frames: stableFrames.map((item) => item.captureMs),
      };
      return frame;
    } finally {
      stableDepth -= 1;
    }
  };

  return {
    device,
    profile,
    ref,
    frames,
    clock,
    assertions,
    captures,
    takeObserve: () => {
      const value = lastObserve;
      lastObserve = undefined;
      return value;
    },
    takeStable: () => {
      const value = lastStable;
      lastStable = undefined;
      return value;
    },
    resetInstrumentation: () => {
      captures.length = 0;
      lastObserve = undefined;
      lastStable = undefined;
    },
  };
}

/* ------------------------------------------------------------------- runs */

async function loadWorkflow(args) {
  if (typeof args.workflow === 'string') {
    return {
      source: 'file',
      workflow: readJson(path.resolve(args.workflow)),
      contentHash: null,
    };
  }
  if (typeof args['asset-root'] !== 'string' || typeof args['workflow-id'] !== 'string') {
    usage();
  }
  const { AssetStore } = await load('core/store/asset-store.js');
  const store = new AssetStore(path.resolve(args['asset-root']));
  const asset = await store.get(args['workflow-id'], args.version);
  const file = asset.files.find((item) => item.path === 'workflow.json');
  if (file === undefined) fail(`${asset.assetId}@${asset.version} has no workflow.json`);
  if (asset.status !== 'published') {
    fail(`${asset.assetId}@${asset.version} is ${asset.status}, not published`);
  }
  return {
    source: 'published',
    workflow: JSON.parse(new TextDecoder().decode(file.data)),
    contentHash: asset.contentHash,
  };
}

async function ensureEntry(ctx, workflow, resetPoint) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const frame = await ctx.device.screenshot();
    const evaluation = await ctx.assertions.evaluate({
      assertions: workflow.entryAssertions,
      frame,
      timeoutMs: 2000,
      signal: new AbortController().signal,
    });
    if (evaluation.passed) return;
    if (resetPoint === undefined) {
      fail('entry assertions do not hold and no reset point was given');
    }
    console.log('[latency] entry assertions failed; resetting with one back click');
    const dispatch = await ctx.device.click(resetPoint, { mode: 'post_message' });
    if (dispatch.outcome !== 'sent') fail(`reset click was ${dispatch.outcome}`);
    await ctx.device.screenshotStable({ timeoutMs: WINDOWED_WAIT });
  }
  fail('entry assertions still do not hold after 3 resets');
}

async function runOnce(ctx, workflow, workflowRef, index, outDir, resetPoint, settleMs) {
  const { runWorkflowReplay } = await load('core/workflow/runner.js');
  const { AssertionLedgerWriter, withLedgerWrites } = await load('app/ledger-update.js');
  const { diffLedger } = await load('core/verify/ledger.js');

  await ensureEntry(ctx, workflow, resetPoint);
  ctx.resetInstrumentation();

  const events = [];
  const rounds = [];
  let openRound;
  // 与组合根一致：断言结果写入账本，观察层按两次快照的差给出 ledgerDiff。
  const ledgerWriter = new AssertionLedgerWriter(ctx.clock);
  const assertions = withLedgerWrites({ inner: ctx.assertions, ledger: ledgerWriter });
  let lastSnapshot;
  const controller = new AbortController();
  const started = Date.now();
  const sessionId = `latency-${Date.now().toString(36)}-${index}`;

  const ports = {
    clock: ctx.clock,
    events: {
      emit: (event) => {
        events.push({ at: Date.now(), type: event.type, stepId: event.stepId });
        if (event.type === 'action.dispatched') {
          openRound = { dispatchMs: event.dispatchMs };
        } else if (event.type === 'verify.completed' && openRound !== undefined) {
          openRound.verify = {
            passed: event.passed,
            attempt: event.attempt,
            frameStability: event.frameStability ?? null,
          };
        }
      },
    },
    frames: ctx.frames,
    trace: {
      seq: 0,
      appendStep: async (record) => {
        const stable = ctx.takeStable();
        const observe = ctx.takeObserve();
        rounds.push({
          run: index,
          step: record.seq,
          stepIndex: rounds.length + 1,
          actionKind: record.action.kind,
          durationMs: record.durationMs,
          status: record.status,
          verifyPassed: openRound?.verify?.passed ?? null,
          assertionCount: record.assertionResults.length,
          dispatchMs: openRound?.dispatchMs ?? null,
          verify: openRound?.verify ?? null,
          observeCaptureMs: observe?.captureMs ?? null,
          observeWallMs: observe?.wallMs ?? null,
          stable,
          startedAt: record.startedAt,
        });
        openRound = undefined;
        return ++ports.trace.seq;
      },
      appendModelCall: async () => {},
    },
    checkpoints: { write: async () => {} },
    assertions,
    probe: {
      run: async () => {
        const frame = await ctx.device.screenshot();
        const windowState = await ctx.device.queryWindowState();
        return {
          inputMode: 'post_message',
          captureMode: frame.mode,
          cacheHit: false,
          evidenceRefs: [{ frameSha256: frame.contentHash }],
          envFingerprint: {
            schemaVersion: 1,
            gameProfileRef: ctx.ref,
            exeIdentity: ctx.profile.exeIdentity,
            windowClass: windowState.windowExists ? 'ClassName' : 'unknown',
            windowMode: 'windowed',
            clientArea: windowState.clientArea ?? { width: 0, height: 0 },
            dpi: 96,
            screenshotSpace: { width: frame.width, height: frame.height },
            captureMode: frame.mode,
            displayHandleResolution: 'matched',
            monitorTopologySignature: 'latency',
            contentProtected: false,
            inputMode: 'post_message',
            maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
            piVersion: '5.14.2',
            binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
            hostIntegrity: 'medium',
            gameIntegrity: 'high',
            windowsBuild: '10.0',
            recordedAt: iso(Date.now()),
          },
          clientArea: windowState.clientArea ?? { width: 0, height: 0 },
        };
      },
    },
    authorization: { request: async () => ({ authId: 'latency', granted: true }) },
  };

  const observer = {
    async read({ ledger }) {
      const pending = ledger.pendingSideEffects;
      const before = lastSnapshot ?? ledgerWriter.snapshot(pending);
      const after = ledgerWriter.snapshot(pending);
      lastSnapshot = after;
      return { anchors: [], ocr: [], ledger: after, ledgerDiff: diffLedger(before, after) };
    },
  };
  const resolver = {
    async resolve(anchor) {
      if (anchor.strategy === 'normalized' || anchor.strategy === 'fixed') {
        return { x: anchor.x, y: anchor.y };
      }
      return undefined;
    },
  };

  let result;
  try {
    result = await runWorkflowReplay(
      { ports, device: ctx.device, observer, resolver },
      {
        workflow,
        workflowRef,
        sessionId,
        windowBindingId: 'latency-binding',
        gameProfileRef: ctx.ref,
      },
      {
        signal: controller.signal,
        runId: `latency-run-${index}`,
        ...(settleMs === undefined ? {} : { settleMs }),
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeFileSync(
      path.join(outDir, `run-${index}-failure.json`),
      `${JSON.stringify({ run: index, error: message, rounds, events }, null, 2)}\n`,
    );
    throw error;
  }

  const run = {
    run: index,
    startedAt: iso(started),
    endedAt: iso(Date.now()),
    elapsedMs: Date.now() - started,
    terminal: result.run.terminal,
    reason: result.run.reason ?? null,
    errorCode: result.run.errorCode ?? null,
    modelCalls: result.run.modelCalls,
    steps: result.run.steps,
    actions: result.replay.actions,
    workflowRef,
  };
  return { run, rounds, events };
}

/* ----------------------------------------------------------------- prepare */

async function commandPrepare(args) {
  if (typeof args.trace !== 'string' || typeof args['asset-root'] !== 'string') usage();
  if (typeof args['workflow-id'] !== 'string' || typeof args.out !== 'string') usage();
  const version = args.version ?? '1.0.0';
  const outDir = path.resolve(args.out);
  mkdirSync(outDir, { recursive: true });

  const [{ compile }, { traceSchema }, { AssetStore }, { executableHash }] = await Promise.all([
    load('core/compiler/compile.js'),
    load('contracts/trace.js'),
    load('core/store/asset-store.js'),
    load('core/compiler/canonical.js'),
  ]);

  const trace = traceSchema.parse(readJson(path.resolve(args.trace)));
  const result = compile(trace, {
    workflowId: args['workflow-id'],
    workflowName: args['workflow-name'] ?? args['workflow-id'],
    version,
    createdAt: new Date().toISOString(),
    origin: 'compile',
    confirmedProgressFields:
      typeof args['progress-fields'] === 'string'
        ? args['progress-fields']
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        : ['screen'],
  });
  if (!result.ok) {
    fail(`compile rejected: ${result.code}/${result.detail}`);
  }

  const store = new AssetStore(path.resolve(args['asset-root']));
  const record = await store.saveCandidate(result.candidate);
  const candidatePath = path.join(outDir, 'candidate.json');
  writeFileSync(candidatePath, `${JSON.stringify(result.candidate, null, 2)}\n`);
  writeFileSync(
    path.join(outDir, 'workflow.json'),
    `${JSON.stringify(result.candidate.proposed, null, 2)}\n`,
  );
  const summary = {
    assetId: record.assetId,
    version: record.version,
    contentHash: record.contentHash,
    candidateId: result.candidate.candidateId,
    executableHash: executableHash(result.candidate.proposed),
    publishBlockers: record.publishBlockers,
    candidatePath,
  };
  writeFileSync(path.join(outDir, 'prepare.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
}

/* -------------------------------------------------------------------- runs */

async function commandRuns(args) {
  if (typeof args.hwnd !== 'string' || typeof args.out !== 'string') usage();
  const runs = Number(args.runs ?? 3);
  const outDir = path.resolve(args.out);
  mkdirSync(outDir, { recursive: true });
  const { workflow, source, contentHash } = await loadWorkflow(args);
  const { executableHash } = await load('core/compiler/canonical.js');
  const workflowRef = {
    id: workflow.id,
    version: workflow.version,
    contentHash: contentHash ?? executableHash(workflow),
  };
  console.log(
    `[latency] ${source} workflow ${workflow.id}@${workflow.version} · ${workflow.steps.length} steps · hash ${workflowRef.contentHash.slice(0, 16)}`,
  );

  const settleMs = typeof args['settle-ms'] === 'string' ? Number(args['settle-ms']) : undefined;
  const resetPoint =
    typeof args['reset-x'] === 'string' && typeof args['reset-y'] === 'string'
      ? { x: Number(args['reset-x']), y: Number(args['reset-y']) }
      : undefined;

  const ctx = await openDevice({ hwnd: args.hwnd, outDir });
  const allRounds = [];
  const allRuns = [];
  try {
    for (let index = 1; index <= runs; index += 1) {
      const { run, rounds, events } = await runOnce(
        ctx,
        workflow,
        workflowRef,
        index,
        outDir,
        resetPoint,
        settleMs,
      );
      allRuns.push(run);
      allRounds.push(...rounds);
      if (run.terminal !== 'Done') {
        writeFileSync(
          path.join(outDir, `run-${index}-failure.json`),
          `${JSON.stringify({ run, rounds, events }, null, 2)}\n`,
        );
      }
      console.log(
        `[latency] run ${index}/${runs}: ${run.terminal} · ${run.steps} steps · modelCalls=${run.modelCalls} · ${run.elapsedMs}ms`,
      );
      if (run.terminal !== 'Done') fail(`run ${index} terminal is ${run.terminal}, not Done`);
      if (run.modelCalls !== 0) fail(`run ${index} called the model ${run.modelCalls} time(s)`);
    }
  } finally {
    ctx.device.cancel('latency');
  }

  const jsonl = allRounds.map((row) => JSON.stringify(row)).join('\n');
  writeFileSync(path.join(outDir, 'runs.jsonl'), `${jsonl}\n`);

  const durations = allRounds.map((row) => row.durationMs);
  const dispatch = allRounds.map((row) => row.dispatchMs).filter((value) => value !== null);
  const stableElapsed = allRounds
    .map((row) => row.stable?.elapsedMs)
    .filter((value) => value !== undefined);
  const stableCapture = allRounds
    .map((row) => row.stable?.captureMs)
    .filter((value) => value !== undefined);
  const observeCapture = allRounds
    .map((row) => row.observeCaptureMs)
    .filter((value) => value !== undefined);

  const byStep = {};
  for (const row of allRounds) {
    const key = String(row.stepIndex);
    byStep[key] ??= [];
    byStep[key].push(row.durationMs);
  }

  const summary = {
    schemaVersion: 1,
    kind: 'g4-latency',
    workflow: {
      id: workflow.id,
      version: workflow.version,
      contentHash: workflowRef.contentHash,
      steps: workflow.steps.length,
    },
    environment: {
      capturedAt: new Date().toISOString(),
      windows: process.env.OS ?? 'Windows',
      node: process.version,
      gameProfile: ctx.profile.name,
      gameVersion: ctx.profile.version,
      screenshotSpace: { width: 1334, height: 720 },
    },
    runs: allRuns,
    validation: {
      runs: allRuns.length,
      passRate: allRuns.every((run) => run.terminal === 'Done' && run.modelCalls === 0) ? 1 : 0,
    },
    samples: {
      steps: allRounds.length,
      runs: allRuns.length,
      perStepDurationMs: describe(durations),
      dispatchMs: describe(dispatch),
      stableElapsedMs: describe(stableElapsed),
      stableCaptureMs: describe(stableCapture),
      observeCaptureMs: describe(observeCapture),
      perStepIndexDurationMs: Object.fromEntries(
        Object.entries(byStep).map(([key, values]) => [key, describe(values)]),
      ),
    },
    modelCalls: allRuns.reduce((sum, run) => sum + run.modelCalls, 0),
  };
  writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(
    `[latency] samples ${allRounds.length} steps · duration p50=${summary.samples.perStepDurationMs.p50}ms p95=${summary.samples.perStepDurationMs.p95}ms`,
  );
  console.log(`[latency] wrote ${path.join(outDir, 'runs.jsonl')} and summary.json`);
}

/* ----------------------------------------------------------------- publish */

async function commandPublish(args) {
  if (typeof args['asset-root'] !== 'string' || typeof args['workflow-id'] !== 'string') usage();
  if (typeof args.version !== 'string' || typeof args.validation !== 'string') usage();
  if (typeof args.out !== 'string') usage();
  const outDir = path.resolve(args.out);
  mkdirSync(outDir, { recursive: true });

  const { AssetStore } = await load('core/store/asset-store.js');
  const store = new AssetStore(path.resolve(args['asset-root']));
  const validationSummary = readJson(path.resolve(args.validation));
  const runs = validationSummary.validation?.runs ?? validationSummary.runs;
  const passRate = validationSummary.validation?.passRate ?? validationSummary.passRate;
  if (typeof runs !== 'number' || typeof passRate !== 'number') {
    fail('validation summary must carry runs and passRate');
  }

  const candidateRecord = await store.candidates.findByAsset({
    assetId: args['workflow-id'],
    version: args.version,
    contentHash: (await store.describe(args['workflow-id'], args.version)).contentHash,
  });
  if (candidateRecord === null) fail('no candidate record is linked to this asset version');

  await store.candidates.approve(candidateRecord.candidateId, {
    actor: '测试发布工程师',
    reason: 'Issue #108 latency evidence',
    validation: { runs, passRate, performedAt: new Date().toISOString() },
  });
  const published = await store.publish(args['workflow-id'], args.version);
  const verified = await store.get(args['workflow-id'], args.version);
  if (verified.status !== 'published')
    fail(`publish readback is ${verified.status}, not published`);

  const record = {
    candidateId: candidateRecord.candidateId,
    published,
    readback: {
      assetId: verified.assetId,
      version: verified.version,
      contentHash: verified.contentHash,
      status: verified.status,
      createdAt: verified.createdAt,
      files: verified.files.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        bytes: file.bytes,
      })),
    },
  };
  writeFileSync(path.join(outDir, 'publish.json'), `${JSON.stringify(record, null, 2)}\n`);
  console.log(JSON.stringify(record, null, 2));
}

/* ------------------------------------------------------------------ frames */

async function commandFrames(args) {
  if (typeof args.hwnd !== 'string' || typeof args.out !== 'string') usage();
  const count = Number(args.count ?? 100);
  const stableRuns = Number(args['stable-runs'] ?? 10);
  const outDir = path.resolve(args.out);
  mkdirSync(outDir, { recursive: true });

  const ctx = await openDevice({ hwnd: args.hwnd, outDir });
  const rows = [];
  const stableRows = [];
  try {
    ctx.resetInstrumentation();
    for (let index = 1; index <= count; index += 1) {
      const started = Date.now();
      const frame = await ctx.device.screenshot();
      rows.push({
        seq: index,
        at: iso(started),
        wallMs: Date.now() - started,
        captureMs: frame.captureMs,
        width: frame.width,
        height: frame.height,
        hash: frame.contentHash.slice(0, 12),
      });
    }
    for (let index = 1; index <= stableRuns; index += 1) {
      const frame = await ctx.device.screenshotStable({ timeoutMs: 1000, pollIntervalMs: 40 });
      const record = ctx.takeStable();
      stableRows.push({
        seq: index,
        stable: frame.stable,
        observedChange: frame.observedChange,
        polls: frame.polls,
        elapsedMs: frame.elapsedMs,
        captureMs: record?.captureMs ?? frame.captureMs,
        pollCaptureMs: record?.frames ?? [],
        elapsedWallMs: record === undefined ? null : record.elapsedMs,
      });
    }
  } finally {
    ctx.device.cancel('latency-frames');
  }

  writeFileSync(
    path.join(outDir, 'frames.jsonl'),
    `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
  );
  writeFileSync(
    path.join(outDir, 'stable.jsonl'),
    `${stableRows.map((row) => JSON.stringify(row)).join('\n')}\n`,
  );
  const summary = {
    schemaVersion: 1,
    kind: 'g4-latency-frames',
    window: { hwnd: args.hwnd },
    count,
    captureMs: describe(rows.map((row) => row.captureMs)),
    wallMs: describe(rows.map((row) => row.wallMs)),
    stable: {
      samples: stableRows.length,
      elapsedMs: describe(stableRows.map((row) => row.elapsedMs)),
      polls: describe(stableRows.map((row) => row.polls)),
      captureMs: describe(stableRows.map((row) => row.captureMs)),
      stableCount: stableRows.filter((row) => row.stable).length,
      observedChangeCount: stableRows.filter((row) => row.observedChange).length,
    },
  };
  writeFileSync(path.join(outDir, 'frames-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
}

/* -------------------------------------------------------------------- main */

const [command, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);
switch (command) {
  case 'prepare':
    await commandPrepare(args);
    break;
  case 'runs':
    await commandRuns(args);
    break;
  case 'publish':
    await commandPublish(args);
    break;
  case 'frames':
    await commandFrames(args);
    break;
  default:
    usage();
}
process.exit(0);
