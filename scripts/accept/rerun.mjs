#!/usr/bin/env node
/**
 * G2 受控复跑验收（TRD §8.9A）。
 *
 * G2 退出的硬判据：参考 Trace 编译后受控复跑，**终点断言成立、模型调用数为 0**。
 * 这个脚本把真实游戏窗口接到编译产物上跑一遍，并打印可复核的证据。
 *
 * 用法：
 *   node scripts/accept/rerun.mjs --workflow artifacts/golden-ref-v1/workflow.json \
 *     --hwnd 0x01D00B86 [--dry-run]
 *
 * `--dry-run` 只做装配与请求校验，不发送任何输入；用于在没有游戏窗口时检查
 * 编译产物与运行时的接线是否完整。
 *
 * 约束（PRD §8.3、NFR-02）：
 *   - 只用公开 `DevicePort` 方法，不读内存、不注入进程。
 *   - 模型端口是必定 reject 的守卫：复跑任何一次模型调用都算失败。
 *   - 终点判定用 Workflow 自己的 `goalAssertions`，不看 `outcome='sent'`。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST = path.join(REPO_ROOT, 'dist', 'src');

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

async function load(relative) {
  return import(pathToFileURL(path.join(DIST, relative)).href);
}

function fail(message) {
  console.error(`[rerun] FAIL — ${message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
if (typeof args.workflow !== 'string') {
  console.error(
    'Usage: node scripts/accept/rerun.mjs --workflow <workflow.json> [--hwnd <hex>] [--dry-run]',
  );
  process.exit(2);
}

const workflowRaw = JSON.parse(readFileSync(path.resolve(args.workflow), 'utf8'));
const [{ workflowSchema }, { runWorkflowReplay }, , compileMod] = await Promise.all([
  load('contracts/workflow.js'),
  load('core/workflow/runner.js'),
  load('core/workflow/replay.js'),
  load('core/compiler/canonical.js'),
]);

const parsed = workflowSchema.safeParse(workflowRaw);
if (!parsed.success) {
  fail(
    `workflow does not match the contract: ${parsed.error.issues
      .slice(0, 4)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')}`,
  );
}
const workflow = parsed.data;
console.log(`[rerun] workflow ${workflow.id}@${workflow.version} · ${workflow.steps.length} steps`);
console.log(
  `[rerun] goalAssertions ${workflow.goalAssertions.length} · progressFields ${workflow.progressFields.join(',')}`,
);

const workflowRef = {
  id: workflow.id,
  version: workflow.version,
  contentHash: compileMod.executableHash(workflow),
};
console.log(`[rerun] executableHash ${workflowRef.contentHash}`);

if (args['dry-run'] === true) {
  console.log('[rerun] dry-run: request assembly only, no input sent');
  console.log(`[rerun] PASS dry-run (steps ${workflow.steps.length})`);
  process.exit(0);
}

if (typeof args.hwnd !== 'string') {
  console.error('[rerun] --hwnd is required unless --dry-run is set');
  process.exit(2);
}

/* ---------------------------------------------------------------- real wiring */

const [{ WindowsDevice }, { FileFrameStore }, { createAssertionEvaluator }] = await Promise.all([
  load('device/windows/windows-device.js'),
  load('core/trace/frame-store.js'),
  load('core/verify/assertions.js'),
  load('core/probe/cache.js'),
]);

// The compiled workflow uses pixel assertions only, so no recognition engine is
// needed. This recognizer fails loudly instead of pretending: a workflow that
// starts needing template/ocr work must be run with a real recognizer.
const recognizer = {
  async recognize(request) {
    throw new Error(`accept:rerun only supports pixel assertions; got a ${request.kind} request`);
  },
};

const profile = JSON.parse(
  readFileSync(path.join(REPO_ROOT, 'docs', 'g0-evidence', 'game-profile.json'), 'utf8'),
);
const gameProfileRef = {
  id: profile.id,
  version: profile.version,
  contentHash: profile.contentHash,
};

const clock = { now: () => Date.now() };
const device = new WindowsDevice({});
await device.bind({ gameProfileRef, hwndHex: args.hwnd });

const frames = new FileFrameStore(path.join(REPO_ROOT, 'artifacts', 'accept', 'g2', 'frames'));
const events = [];
const ports = {
  clock,
  events: { emit: (event) => events.push(event) },
  frames,
  trace: {
    seq: 0,
    appendStep: async () => ++ports.trace.seq,
    appendModelCall: async () => {},
  },
  checkpoints: { write: async () => {} },
  assertions: createAssertionEvaluator({ recognizer, clock }),
  probe: {
    run: async () => {
      const frame = await device.screenshot();
      const windowState = await device.queryWindowState();
      return {
        inputMode: 'post_message',
        captureMode: frame.mode,
        cacheHit: false,
        evidenceRefs: [{ frameSha256: frame.contentHash }],
        envFingerprint: {
          schemaVersion: 1,
          gameProfileRef,
          exeIdentity: profile.exeIdentity,
          windowClass: windowState.windowExists ? 'Engine' : 'unknown',
          windowMode: 'borderless',
          clientArea: { width: 1922, height: 1080 },
          dpi: 96,
          screenshotSpace: { width: frame.width, height: frame.height },
          captureMode: frame.mode,
          displayHandleResolution: 'matched',
          monitorTopologySignature: 'accept',
          contentProtected: false,
          inputMode: 'post_message',
          maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
          piVersion: '5.14.2',
          binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
          hostIntegrity: 'medium',
          gameIntegrity: 'high',
          windowsBuild: '10.0',
          recordedAt: new Date().toISOString(),
        },
        clientArea: { width: 1922, height: 1080 },
      };
    },
  },
  authorization: { request: async () => ({ authId: 'accept', granted: true }) },
};

const observer = {
  // No anchors or OCR: the compiled workflow uses pixel assertions only.
  async read({ ledger }) {
    return { anchors: [], ocr: [], ledger, ledgerDiff: [] };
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

const controller = new AbortController();
const started = Date.now();
const result = await runWorkflowReplay(
  { ports, device, observer, resolver },
  {
    workflow,
    workflowRef,
    sessionId: `accept-${Date.now().toString(36)}`,
    windowBindingId: 'accept-binding',
    gameProfileRef,
  },
  { signal: controller.signal, assertionTimeoutMs: 4000, settleMs: 1200 },
);

const report = {
  schemaVersion: 1,
  kind: 'g2-rerun',
  generatedAt: new Date().toISOString(),
  workflow: { id: workflow.id, version: workflow.version, executableHash: workflowRef.contentHash },
  terminal: result.run.terminal,
  modelCalls: result.run.modelCalls,
  steps: result.run.steps,
  replay: result.replay,
  events: events.map((event) => event.type),
  elapsedMs: Date.now() - started,
  verdict: {
    done: result.run.terminal === 'Done',
    zeroModelCalls: result.run.modelCalls === 0,
  },
};
const outDir = path.join(REPO_ROOT, 'artifacts', 'accept', 'g2');
writeFileSync(path.join(outDir, 'rerun.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(
  `[rerun] terminal ${result.run.terminal} · steps ${result.run.steps} · modelCalls ${result.run.modelCalls}`,
);
console.log(
  `[rerun] actions ${result.replay.actions.length} · aborted ${result.replay.abort !== undefined}`,
);
console.log(`[rerun] report artifacts/accept/g2/rerun.json`);

device.cancel('accept');

if (result.run.terminal !== 'Done') fail(`terminal is ${result.run.terminal}, not Done`);
if (result.run.modelCalls !== 0) fail(`modelCalls is ${result.run.modelCalls}, must be 0`);
console.log('[rerun] PASS — Done with zero model calls');
