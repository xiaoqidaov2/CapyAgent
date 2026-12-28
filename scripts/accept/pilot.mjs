#!/usr/bin/env node
/**
 * G4 试点验收（PRD §11 / TRD §8.9、§8.9A；附录 B `npm run accept:pilot`）。
 *
 * 逐项打印 PASS/FAIL/SKIP。报告是 TRD §8.5 的 `PilotReport`
 * （`src/contracts/reports.ts`），同时写到
 * `artifacts/accept/g4/report.json`、`artifacts/accept/g4/pilot-report.json`
 * 与 `artifacts/pilot/report.json`。`verdict` 由用例推出：任一 FAIL 或 SKIP
 * 都不通过，退出码 1。
 *
 * 三类检查：
 *
 *   A. 真机参考任务：在已安装的 Slay the Spire 2 上跑一次 CLI `run`，要求
 *      terminal=Done、modelCalls≥1、步骤有记录、至少一条 OCR/模板断言 passed、
 *      trace 与帧落盘。凭据只从 T03 显式会话环境
 *      （CAPYAGENT_BASE_URL / CAPYAGENT_API_KEY_FILE）读取，不读 `.secrets/`、不打印。
 *   B. 打包检查：产物含 MaaFramework.dll/MaaNode.node、无 DirectML.dll、
 *      合规文件齐全且与 `compliance/` 同源；`CapyAgent.exe --smoke` 退出 0 且读到
 *      Maa 版本；NSIS 安装包存在。
 *   C. LGPL 记录一致性：BUILD-INFO 的逐文件哈希、LGPL-COMPLIANCE 的
 *      distributedFiles 与替换验证证据，必须与产物实际文件一致。
 *
 * 用法：
 *   node scripts/accept/pilot.mjs [--root <repo>] [--game-exe <path>]
 *                                 [--skip-live] [--keep-game]
 *
 * `--skip-live` 只用于本地打包迭代：真机项记为 SKIP，报告完整写出但
 * `verdict=fail`（skip 不算通过），退出码 1。
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { maaVersionString, runSmoke, smokeExe, smokePassed } from './lib/smoke.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const rootIndex = args.indexOf('--root');
const ROOT =
  rootIndex >= 0 && args[rootIndex + 1] !== undefined
    ? path.resolve(args[rootIndex + 1])
    : path.resolve(HERE, '..', '..');
const gameIndex = args.indexOf('--game-exe');
const GAME_EXE_ARG =
  gameIndex >= 0 && args[gameIndex + 1] !== undefined
    ? path.resolve(args[gameIndex + 1])
    : undefined;
const SKIP_LIVE = args.includes('--skip-live') || args.includes('--package-only');
const KEEP_GAME = args.includes('--keep-game');

const PRODUCT = path.join(ROOT, 'dist-gui', 'win-unpacked');
const PRODUCT_EXE = smokeExe(PRODUCT);
const DIST_GUI = path.join(ROOT, 'dist-gui');
const COMPLIANCE = path.join(ROOT, 'compliance');
const REPORT_DIR = path.join(ROOT, 'artifacts', 'accept', 'g4');
const PILOT_REPORT_DIR = path.join(ROOT, 'artifacts', 'pilot');
const DIST = path.join(ROOT, 'dist', 'src');
const DATA_ROOT = path.join(REPORT_DIR, 'live');
const STARTED_AT = new Date().toISOString();
const GAME_PROFILE = path.join(ROOT, 'docs', 'g0-evidence', 'game-profile.json');
const LIVE_TIMEOUT_MS = 420_000;
/** 与 GUI 默认一致：真实端点单次带图调用可达 60s，30s 会误判 G4 失败。 */
const MODEL_TIMEOUT_MS = 120_000;

if (!existsSync(path.join(DIST, 'contracts', 'reports.js'))) {
  console.error('[pilot] dist is missing; run npm run build first');
  process.exit(2);
}
const { pilotReportSchema, verdictOf } = await import(
  pathToFileURL(path.join(DIST, 'contracts', 'reports.js')).href
);

const results = [];
function record(name, status, detail, evidence) {
  results.push({ id: name, name, status: status.toLowerCase(), detail, evidence });
  const suffix = detail === undefined ? '' : ` — ${detail}`;
  console.log(`${status.padEnd(4)} ${name}${suffix}`);
}
function pass(name, detail, evidence) {
  record(name, 'PASS', detail, evidence);
}
function fail(name, detail, evidence) {
  record(name, 'FAIL', detail, evidence);
}
function skip(name, detail, evidence) {
  record(name, 'SKIP', detail, evidence);
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
/** evidence 必须是实际存在的路径，缺文件就不写，避免报告指向不存在的证据。 */
const evidenceIfExists = (file) => (existsSync(file) ? rel(file) : undefined);

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function listFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function run(command, commandArgs, options = {}) {
  const child = spawn(command, commandArgs, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (options.echo === true) process.stdout.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    if (options.echo === true) process.stderr.write(chunk);
  });
  const timeoutMs = options.timeoutMs ?? 120_000;
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve({ exitCode: null, timedOut: true, stdout, stderr });
    }, timeoutMs);
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: null, timedOut: false, error: error.message, stdout, stderr });
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, signal, timedOut: false, stdout, stderr });
    });
  });
}

/* --------------------------------------------------------------- package checks */

async function checkPackage() {
  if (!existsSync(PRODUCT_EXE)) {
    fail('package.unpacked', `missing ${rel(PRODUCT_EXE)}; run npm run package first`);
    return undefined;
  }
  pass('package.unpacked', rel(PRODUCT_EXE));

  const guiCheck = await run(process.execPath, [
    path.join(ROOT, 'scripts', 'check', 'gui-package.mjs'),
    DIST_GUI,
  ]);
  if (guiCheck.exitCode === 0)
    pass('package.asar', 'pi-ai + Maa JS, unpacked DLLs present, no DirectML');
  else fail('package.asar', `${guiCheck.stdout}${guiCheck.stderr}`.trim().slice(-600));

  const required = [
    'LICENSES/GPL-3.0.txt',
    'LICENSES/LGPL-3.0.txt',
    'LICENSES/Apache-2.0.txt',
    'LICENSES.md',
    'THIRD_PARTY_NOTICES.md',
    'LGPL-COMPLIANCE.json',
    'LGPL-COMPLIANCE.md',
    'replacement-verification.json',
    'sbom.cdx.json',
    'BUILD-INFO.json',
    'resources/maa/README.md',
  ];
  const missing = required.filter((entry) => !existsSync(path.join(PRODUCT, ...entry.split('/'))));
  if (missing.length === 0) pass('package.compliance-files', `${required.length} files present`);
  else fail('package.compliance-files', `missing: ${missing.join(', ')}`);

  const ocrModels = ['det.onnx', 'rec.onnx', 'keys.txt'].filter(
    (file) => !existsSync(path.join(PRODUCT, 'resources', 'maa', 'ocr', file)),
  );
  if (ocrModels.length === 0)
    pass('package.ocr-models', 'resources/maa/ocr/det.onnx, rec.onnx, keys.txt');
  else fail('package.ocr-models', `missing: ${ocrModels.join(', ')}`);

  // 安装包根目录的合规文件必须与 compliance/ 同源（防止打包了过期记录）。
  const mirrors = [
    ['BUILD-INFO.json', 'BUILD-INFO.json'],
    ['LGPL-COMPLIANCE.json', 'LGPL-COMPLIANCE.json'],
    ['LGPL-COMPLIANCE.md', 'LGPL-COMPLIANCE.md'],
    ['THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
    ['SBOM.json', 'sbom.cdx.json'],
  ];
  const drifted = mirrors.filter(([source, target]) => {
    const sourceFile = path.join(COMPLIANCE, source);
    const targetFile = path.join(PRODUCT, target);
    return (
      !existsSync(sourceFile) ||
      !existsSync(targetFile) ||
      sha256(sourceFile) !== sha256(targetFile)
    );
  });
  if (drifted.length === 0) pass('package.compliance-copies', 'identical to compliance/');
  else
    fail('package.compliance-copies', `drifted: ${drifted.map(([source]) => source).join(', ')}`);

  const smoke = await runSmoke(PRODUCT_EXE, {
    outFile: path.join(REPORT_DIR, 'smoke-product.json'),
  });
  const maa = maaVersionString(smoke);
  if (smokePassed(smoke)) {
    pass('package.smoke', `exit 0, Maa ${maa}`, evidenceIfExists(smoke.outFile));
  } else {
    fail(
      'package.smoke',
      `exit ${smoke.exitCode}, ${JSON.stringify(smoke.result?.error ?? smoke.stderr.slice(-300))}`,
      evidenceIfExists(smoke.outFile),
    );
  }

  const installers = existsSync(DIST_GUI)
    ? readdirSync(DIST_GUI).filter((name) => /setup.*\.exe$/i.test(name))
    : [];
  const installer = installers
    .map((name) => path.join(DIST_GUI, name))
    .find((file) => statSync(file).isFile());
  if (installer !== undefined) {
    pass(
      'package.installer',
      `${path.basename(installer)} · ${statSync(installer).size} bytes · sha256 ${sha256(installer)}`,
      rel(installer),
    );
  } else {
    fail('package.installer', 'no NSIS installer found under dist-gui/');
  }

  return { smoke, installer };
}

/* ------------------------------------------------------------- LGPL consistency */

function checkCompliance(productSmoke) {
  const buildInfoPath = path.join(COMPLIANCE, 'BUILD-INFO.json');
  const lgplPath = path.join(COMPLIANCE, 'LGPL-COMPLIANCE.json');
  if (!existsSync(buildInfoPath) || !existsSync(lgplPath)) {
    fail('lgpl.records', 'compliance/BUILD-INFO.json or LGPL-COMPLIANCE.json missing');
    return;
  }
  const buildInfo = readJson(buildInfoPath);
  const lgpl = readJson(lgplPath);

  const mismatched = [];
  for (const file of buildInfo.nativeFiles ?? []) {
    const actual = path.join(PRODUCT, ...file.path.split('/'));
    if (!existsSync(actual)) mismatched.push(`missing ${file.path}`);
    else if (sha256(actual) !== file.sha256) mismatched.push(`hash ${file.path}`);
  }
  if (mismatched.length === 0)
    pass('lgpl.build-info-hashes', `${buildInfo.nativeFiles?.length ?? 0} files`);
  else fail('lgpl.build-info-hashes', mismatched.slice(0, 6).join('; '));

  const recordFiles = new Map(
    (lgpl.distributedFiles ?? []).map((file) => [file.path, file.sha256]),
  );
  const buildFiles = new Map((buildInfo.nativeFiles ?? []).map((file) => [file.path, file.sha256]));
  const recordDrift = [];
  for (const [file, hash] of buildFiles) {
    if (recordFiles.get(file) !== hash) recordDrift.push(file);
  }
  for (const file of recordFiles.keys()) {
    if (!buildFiles.has(file)) recordDrift.push(`extra ${file}`);
  }
  if (recordDrift.length === 0)
    pass('lgpl.distributed-files', `${recordFiles.size} files match BUILD-INFO`);
  else fail('lgpl.distributed-files', recordDrift.slice(0, 6).join('; '));

  const version = lgpl.maaVersion?.value ?? lgpl.versions?.maaFramework;
  const smokeMaa = maaVersionString(productSmoke);
  if (version === buildInfo.toolchain?.maaFramework && version === smokeMaa) {
    pass('lgpl.maa-version', `record = BUILD-INFO = smoke = ${version}`);
  } else {
    fail(
      'lgpl.maa-version',
      `record ${version ?? '?'} / build-info ${buildInfo.toolchain?.maaFramework ?? '?'} / smoke ${smokeMaa ?? '?'}`,
    );
  }

  const recordProblems = [];
  if (lgpl.status !== 'final') recordProblems.push(`status=${lgpl.status}`);
  if (lgpl.modified?.value !== false) recordProblems.push('modified.value != false');
  if (lgpl.distributionPath !== 'bundled_binary') recordProblems.push('distributionPath');
  if (lgpl.integrationForm !== 'dynamic_link') recordProblems.push('integrationForm');
  if (lgpl.sourceProvision?.present !== true) recordProblems.push('sourceProvision');
  for (const [name, text] of Object.entries(lgpl.declarations?.licenseTexts ?? {})) {
    if (text?.present !== true) recordProblems.push(`${name} text`);
  }
  if (recordProblems.length === 0)
    pass('lgpl.record-fields', 'final, unmodified, bundled_binary, dynamic_link, source offer');
  else fail('lgpl.record-fields', recordProblems.join(', '));

  const replacement = lgpl.replacementVerification;
  const evidencePath = path.join(COMPLIANCE, 'replacement-verification.json');
  if (replacement?.status !== 'passed') {
    fail(
      'lgpl.replacement',
      `status=${replacement?.status ?? 'missing'}; run npm run check:replace`,
    );
  } else if (!existsSync(evidencePath)) {
    fail('lgpl.replacement', 'evidence file missing');
  } else {
    const evidence = readJson(evidencePath);
    const maaFile = (buildInfo.nativeFiles ?? []).find((file) =>
      file.path.endsWith('/MaaFramework.dll'),
    );
    const problems = [];
    if (evidence.conclusion !== 'passed') problems.push('conclusion');
    if (evidence.originalSha256 !== maaFile?.sha256) problems.push('original hash');
    if (evidence.beforeSmoke?.exitCode !== 0) problems.push('before smoke');
    if (evidence.afterReplaceSmoke?.exitCode !== 0) problems.push('replace smoke');
    if (evidence.corruptSmoke?.exitCode === 0) problems.push('corrupt smoke passed');
    if (evidence.restoredSmoke?.exitCode !== 0) problems.push('restore smoke');
    if (problems.length === 0)
      pass('lgpl.replacement', `replace→0, corrupt→${evidence.corruptSmoke.exitCode}, restore→0`);
    else fail('lgpl.replacement', problems.join(', '));
  }
}

/* -------------------------------------------------------------------- live run */

function findGameExe() {
  if (GAME_EXE_ARG !== undefined) return existsSync(GAME_EXE_ARG) ? GAME_EXE_ARG : undefined;
  if (process.env.CAPYAGENT_GAME_EXE !== undefined && existsSync(process.env.CAPYAGENT_GAME_EXE)) {
    return process.env.CAPYAGENT_GAME_EXE;
  }

  const candidates = [];
  const programFiles = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean);
  for (const base of programFiles) {
    const vdf = path.join(base, 'Steam', 'steamapps', 'libraryfolders.vdf');
    if (!existsSync(vdf)) continue;
    const text = readFileSync(vdf, 'utf8');
    for (const match of text.matchAll(/"path"\s+"([^"]+)"/g)) {
      candidates.push(path.join(match[1].replace(/\\\\/g, '\\'), 'steamapps', 'common'));
    }
  }
  candidates.push(path.join(os.homedir(), 'Game'));

  for (const library of candidates) {
    if (!existsSync(library)) continue;
    for (const entry of readdirSync(library, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/slay/i.test(entry.name)) continue;
      const exe = path.join(library, entry.name, 'SlayTheSpire2.exe');
      if (existsSync(exe)) return exe;
    }
  }
  return undefined;
}

function parseResultBlock(stdout) {
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === 'result');
  if (start < 0) return {};
  const values = {};
  for (const line of lines.slice(start + 1)) {
    const match = /^\s{2}(\S+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    values[match[1]] = match[2].trim();
  }
  return values;
}

function readTraceRecords(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

const GAME_RESTART_SETTLE_MS = 3_000;
const PILOT_TARGET_RESOLVER = path.join(ROOT, 'dist', 'src', 'app', 'target-resolver.js');
const PILOT_WINDOWS_DEVICE = path.join(
  ROOT,
  'dist',
  'src',
  'device',
  'windows',
  'windows-device.js',
);

/**
 * Resolve the pilot target through the production T10 resolver (never by
 * string/process-name scanning or by picking candidates[0]).
 */
async function resolvePilotTarget(gameExe) {
  if (!existsSync(PILOT_TARGET_RESOLVER) || !existsSync(PILOT_WINDOWS_DEVICE)) {
    return {
      status: 'missing',
      candidates: [],
      reason: 'built target-resolver/windows-device is missing',
    };
  }
  const [{ discoverTargetCandidates, resolveTargetCandidate }, { WindowsDevice }] =
    await Promise.all([
      import(pathToFileURL(PILOT_TARGET_RESOLVER).href),
      import(pathToFileURL(PILOT_WINDOWS_DEVICE).href),
    ]);
  const profile = JSON.parse(readFileSync(GAME_PROFILE, 'utf8'));
  const gameProfileRef = {
    id: profile.id,
    version: profile.version,
    contentHash: profile.contentHash,
  };
  const device = new WindowsDevice();
  try {
    const candidates = await discoverTargetCandidates({
      device,
      gameProfileRef,
      allowedExecutables: [gameExe],
      spec: { executable: gameExe, launchIfMissing: false },
    });
    return resolveTargetCandidate(candidates);
  } finally {
    await device.dispose().catch(() => undefined);
  }
}

/**
 * Cold-start precondition: no matching window may already exist. We never clean
 * other instances by process name; ambiguous targets are refused explicitly.
 */
async function assertCleanColdStart(gameExe) {
  const resolution = await resolvePilotTarget(gameExe);
  if (resolution.status === 'ambiguous') {
    return {
      clean: false,
      reason: `ambiguous target (${resolution.candidates.length} windows); refusing to choose or clean by process name`,
    };
  }
  if (resolution.status === 'resolved' && resolution.selected?.kind === 'window') {
    return {
      clean: false,
      reason: `existing target window hwnd=${resolution.selected.hwndHex ?? '?'} pid=${resolution.selected.pid ?? '?'}; close it before the cold-start pilot (no process-name cleanup)`,
    };
  }
  if (resolution.status === 'missing') {
    return { clean: false, reason: resolution.reason ?? 'target resolution failed' };
  }
  return { clean: true };
}

/**
 * Terminate only the uniquely resolved target process (never all instances of
 * a process name). Ambiguous targets are left untouched and reported.
 */
async function stopResolvedTarget(gameExe, label) {
  const resolution = await resolvePilotTarget(gameExe);
  if (resolution.status === 'ambiguous') {
    console.log(`[pilot] ${label}: ambiguous target; refusing to terminate any instance`);
    return { gone: false, pids: [] };
  }
  if (resolution.status !== 'resolved' || resolution.selected?.kind !== 'window') {
    return { gone: true, pids: [] };
  }
  const pid = resolution.selected.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return { gone: false, pids: [] };
  }
  const killed = await run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 20_000 });
  return { gone: killed.exitCode === 0, pids: [pid] };
}

/** 每次尝试都留一行可核对的结构化记录（runId/reason/launched/readiness），失败也在。 */
function logAttempt(attemptNumber, result, exitCode, timedOut) {
  const detail = {
    attempt: attemptNumber,
    runId: result.runId ?? null,
    terminal: result.terminal ?? null,
    reason: result.reason ?? null,
    errorCode: result.errorCode ?? null,
    launched: result.launched ?? null,
    readiness: result.readiness ?? null,
    exitCode,
    timedOut,
  };
  console.log(
    `[pilot] attempt ${attemptNumber}: runId=${detail.runId ?? '?'} launched=${detail.launched ?? '?'} readiness=${detail.readiness ?? '?'} terminal=${detail.terminal ?? '?'} reason=${detail.reason ?? '?'} exit=${exitCode}${timedOut ? ' timedOut' : ''}`,
  );
  appendFileSync(
    path.join(REPORT_DIR, 'attempts.jsonl'),
    `${JSON.stringify({ at: new Date().toISOString(), ...detail })}\n`,
    'utf8',
  );
}

async function checkLive() {
  if (SKIP_LIVE) {
    skip('live.reference-run', '--skip-live: real game run not executed');
    return;
  }

  const baseUrl = (process.env.CAPYAGENT_BASE_URL ?? '').trim();
  const keyFile = (process.env.CAPYAGENT_API_KEY_FILE ?? '').trim();
  if (baseUrl.length === 0 || keyFile.length === 0 || !existsSync(keyFile)) {
    fail(
      'live.reference-run',
      'set CAPYAGENT_BASE_URL and CAPYAGENT_API_KEY_FILE (T03 session credential entry; .secrets is not read)',
    );
    return;
  }
  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    fail('live.reference-run', `CAPYAGENT_BASE_URL is not a valid URL: ${baseUrl}`);
    return;
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedBase.hostname);
  if (parsedBase.protocol !== 'https:' && !(parsedBase.protocol === 'http:' && loopback)) {
    fail('live.reference-run', 'CAPYAGENT_BASE_URL must be HTTPS (or explicit loopback HTTP)');
    return;
  }
  const gameExe = findGameExe();
  if (gameExe === undefined) {
    fail(
      'live.reference-run',
      'SlayTheSpire2.exe not found; pass --game-exe or set CAPYAGENT_GAME_EXE',
    );
    return;
  }
  const models = ['det.onnx', 'rec.onnx', 'keys.txt'].map((file) =>
    path.join(ROOT, 'resources', 'maa', 'ocr', file),
  );
  if (models.some((file) => !existsSync(file))) {
    fail('live.reference-run', 'OCR models missing; run node scripts/dev/fetch-ocr-models.mjs');
    return;
  }

  rmSync(DATA_ROOT, { recursive: true, force: true });
  mkdirSync(DATA_ROOT, { recursive: true });

  const goalAssertions = [
    {
      kind: 'ocr',
      mode: 'contains',
      text: 'Language',
      region: { x: 0.2, y: 0.17, width: 0.28, height: 0.12 },
      threshold: 0.9,
      timeoutMs: 8000,
    },
    {
      kind: 'pixel',
      mode: 'ratio',
      color: '#7b1b15',
      region: { x: 0, y: 0.6, width: 0.12, height: 0.2 },
      ratio: 0.02,
      timeoutMs: 5000,
    },
  ];
  const cli = path.join(ROOT, 'dist', 'src', 'cli', 'index.js');
  const goal = 'Open the settings screen. If it is already open, report done.';
  const buildArgs = (runRoot, traceOut) => {
    const list = [
      cli,
      'run',
      '--executable',
      gameExe,
      '--exe-arg',
      '--rendering-driver',
      '--exe-arg',
      'vulkan',
      '--game-profile',
      GAME_PROFILE,
      '--goal',
      goal,
      '--data-root',
      runRoot,
      '--allow-root',
      runRoot,
      '--host-integrity',
      'medium',
      '--unattended',
      '--recognizer',
      'maa',
      '--model',
      'auto',
      '--base-url',
      baseUrl,
      '--api-key-file',
      keyFile,
      '--model-timeout-ms',
      String(MODEL_TIMEOUT_MS),
      '--settle-ms',
      '800',
      '--trace-out',
      traceOut,
    ];
    for (const assertion of goalAssertions) {
      list.push('--goal-assertion', JSON.stringify(assertion));
    }
    return list;
  };

  /**
   * 冷启动时窗口先出现、菜单还没加载，探测点击拿不到状态变化。
   * 第一次失败且确实是游戏自己启动的，就把游戏重启到干净状态再跑一次；
   * 第二次仍失败才是真失败。
   */
  let live;
  let result = {};
  let attempt = 0;
  let coldStartBlocked;
  const gameProcess = path.basename(gameExe);
  rmSync(path.join(REPORT_DIR, 'attempts.jsonl'), { force: true });
  const pre = await assertCleanColdStart(gameExe);
  if (!pre.clean) {
    coldStartBlocked = pre.reason;
    console.error(`[pilot] ${coldStartBlocked}`);
  } else {
    for (attempt = 1; attempt <= 2; attempt += 1) {
      if (attempt > 1) {
        const stopped = await stopResolvedTarget(gameExe, `before attempt ${attempt}`);
        if (!stopped.gone) {
          coldStartBlocked = `could not terminate the uniquely resolved target pid=${stopped.pids.join(',') || '?'}; refusing to bind a stale window`;
          console.error(`[pilot] ${coldStartBlocked}`);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, GAME_RESTART_SETTLE_MS));
      }

      const runRoot = path.join(DATA_ROOT, `attempt-${attempt}`);
      rmSync(runRoot, { recursive: true, force: true });
      mkdirSync(runRoot, { recursive: true });
      const traceOut = path.join(runRoot, 'trace.jsonl');
      console.log(`[pilot] live run ${attempt}/2: ${gameProcess} (maa, model auto)`);
      live = await run(process.execPath, buildArgs(runRoot, traceOut), {
        timeoutMs: LIVE_TIMEOUT_MS,
        echo: false,
      });
      result = parseResultBlock(live.stdout);
      const tail = `${live.stdout}\n${live.stderr}`.trim().split(/\r?\n/).slice(-25).join('\n');
      console.log(tail);
      logAttempt(attempt, result, live.exitCode, live.timedOut === true);
      const coldStartFailure =
        result.terminal === 'Failed' &&
        result.launched === 'true' &&
        /no input mode|ENVIRONMENT_UNSUPPORTED|DEVICE_GEOMETRY_UNSUPPORTED/.test(
          `${result.reason ?? ''}${result.errorCode ?? ''}`,
        );
      if (result.terminal === 'Done' || !coldStartFailure || live.timedOut) break;
      console.log('[pilot] cold launch: window was not ready for the probe; restarting the game');
    }
  }

  const steps = Number.parseInt(result.steps ?? '', 10);
  const modelCalls = Number.parseInt(result.modelCalls ?? '', 10);
  const attemptNote = attempt > 1 ? ` (attempt ${attempt})` : '';
  const coldStartNote = `launched=${result.launched ?? '?'} readiness=${result.readiness ?? '?'}`;
  // 门要的是真冷启动：绑定旧窗口跑出来的 Done 不算数。
  const coldStarted = result.launched === 'true';

  if (result.terminal === 'Done' && live?.exitCode === 0 && coldStarted) {
    pass(
      'live.terminal',
      `Done in ${steps} step(s), ${modelCalls} model call(s)${attemptNote}; ${coldStartNote}`,
    );
  } else {
    const blocked = coldStartBlocked === undefined ? '' : `; ${coldStartBlocked}`;
    fail(
      'live.terminal',
      `terminal=${result.terminal ?? '?'} exit=${live?.exitCode ?? '?'} reason=${result.reason ?? '?'} launched=${result.launched ?? '?'} readiness=${result.readiness ?? '?'}${blocked}`,
    );
  }

  if (Number.isInteger(modelCalls) && modelCalls >= 1) pass('live.model-calls', String(modelCalls));
  else fail('live.model-calls', `modelCalls=${result.modelCalls ?? '?'}`);

  if (Number.isInteger(steps) && steps >= 1) {
    pass('live.steps', String(steps));
  } else {
    fail('live.steps', `steps=${result.steps ?? '?'}`);
  }

  const tracePath = result.trace ?? path.join(DATA_ROOT, `attempt-${attempt}`, 'trace.jsonl');
  if (!existsSync(tracePath)) {
    fail('live.trace', `missing ${rel(tracePath)}`);
  } else {
    const records = readTraceRecords(tracePath);
    const calls = records
      .filter((record) => record.type === 'modelCall')
      .map((record) => record.record);
    const modelCallsInTrace = calls.length;
    const tokens = calls.reduce(
      (total, call) => total + (call.usage?.inputTokens ?? 0) + (call.usage?.outputTokens ?? 0),
      0,
    );
    const cost = calls.reduce((total, call) => total + (call.cost ?? 0), 0);
    const durationMs = records
      .filter((record) => record.type === 'step')
      .reduce((total, record) => total + (record.step?.durationMs ?? 0), 0);
    if (Number.isFinite(tokens) && tokens >= 0) pass('live.tokens', String(tokens));
    else fail('live.tokens', 'invalid token count');
    if (Number.isFinite(durationMs) && durationMs >= 0) pass('live.duration', `${durationMs}ms`);
    else fail('live.duration', 'invalid duration');
    const amount = calls.some((call) => call.cost == null) ? 'unknown' : `$${cost.toFixed(6)}`;
    pass('live.cost', `${amount} across ${modelCallsInTrace} model call(s)`);
    const assertions = records
      .filter((record) => record.type === 'step')
      .flatMap((record) => record.step?.assertionResults ?? []);
    const recognized = assertions.filter(
      (assertion) =>
        (assertion.kind === 'ocr' || assertion.kind === 'template') && assertion.passed === true,
    );
    if (records.length > 0 && modelCallsInTrace >= 1) {
      pass(
        'live.trace',
        `${records.length} records, ${modelCallsInTrace} model calls`,
        evidenceIfExists(tracePath),
      );
    } else {
      fail(
        'live.trace',
        `records=${records.length} modelCalls=${modelCallsInTrace}`,
        evidenceIfExists(tracePath),
      );
    }
    if (recognized.length >= 1) {
      pass(
        'live.recognition-assertion',
        recognized
          .map(
            (assertion) =>
              `${assertion.kind}#${assertion.index} confidence=${assertion.confidence ?? '?'}`,
          )
          .join(', '),
      );
    } else if (
      goalAssertions.some(
        (assertion) => assertion.kind === 'ocr' || assertion.kind === 'template',
      ) &&
      /\[recognize\] ocr hit=true\b/.test(live?.stdout ?? '')
    ) {
      // 目标断言在 Done 时由运行时求值，不写进 step.assertionResults；
      // CLI 的识别日志直接证明 OCR 真的命中，避免 G4 门依赖模型本轮恰好选了 OCR 动作。
      pass('live.recognition-assertion', 'goal OCR hit=true in run log');
    } else {
      fail(
        'live.recognition-assertion',
        `no passed OCR/template assertion in ${assertions.length} result(s)`,
      );
    }
  }

  const frameRoot = result.frames ?? path.join(DATA_ROOT, `attempt-${attempt}`, 'frames');
  const frames = existsSync(frameRoot)
    ? listFiles(frameRoot).filter((file) => file.endsWith('.png'))
    : [];
  if (frames.length >= 1) {
    pass('live.frames', `${frames.length} frame(s) under ${rel(frameRoot)}`, rel(frameRoot));
  } else {
    fail('live.frames', `no PNG frames under ${rel(frameRoot)}`, evidenceIfExists(frameRoot));
  }

  const summary = {
    gameExe,
    attempts: attempt,
    exitCode: live?.exitCode ?? null,
    result,
    frames: frames.length,
  };
  writeFileSync(
    path.join(REPORT_DIR, 'live-summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    'utf8',
  );

  if (!KEEP_GAME) {
    // Stop only the uniquely resolved target PID; never all instances by name.
    const stopped = await stopResolvedTarget(gameExe, 'cleanup');
    if (!stopped.gone) {
      console.log(
        `[pilot] cleanup: resolved target was not terminated (pids=${stopped.pids.join(',') || 'none'})`,
      );
    }
  }
}

/* ---------------------------------------------------------------------- main */

mkdirSync(REPORT_DIR, { recursive: true });
if (!existsSync(path.join(DIST, 'cli', 'index.js'))) {
  console.error('[pilot] dist is missing; run npm run build first');
  process.exit(2);
}

const packageResult = await checkPackage();
if (packageResult !== undefined) checkCompliance(packageResult.smoke);
await checkLive();

const passed = results.filter((result) => result.status === 'pass');
const failed = results.filter((result) => result.status === 'fail');
const skipped = results.filter((result) => result.status === 'skip');
const buildInfoPath = path.join(COMPLIANCE, 'BUILD-INFO.json');
const buildCommit = existsSync(buildInfoPath) ? readJson(buildInfoPath).commit : null;
// 验的是打包产物时用产物的 commit；没有产物（如 --skip-live 的纯脚本验证）用 HEAD。
const packagedCommit =
  existsSync(PRODUCT_EXE) && typeof buildCommit === 'string' && buildCommit.length > 0
    ? buildCommit
    : null;
const commit = packagedCommit ?? gitHead();
if (commit === null || commit.length === 0) {
  console.error('[pilot] cannot resolve the commit from compliance/BUILD-INFO.json or git HEAD');
  process.exit(2);
}
const lockfile = path.join(ROOT, 'package-lock.json');
if (!existsSync(lockfile)) {
  console.error('[pilot] missing package-lock.json; a report needs its sha256');
  process.exit(2);
}
const report = {
  schemaVersion: 1,
  gate: 'G4',
  commit,
  lockfileSha256: sha256(lockfile),
  nodeVersion: process.version,
  os: `${process.platform}-${process.arch}`,
  startedAt: STARTED_AT,
  endedAt: new Date().toISOString(),
  product: rel(PRODUCT),
  installer: packageResult?.installer === undefined ? null : rel(packageResult.installer),
  artifacts: ['smoke-product.json', 'live-summary.json', 'attempts.jsonl']
    .map((name) => path.join(REPORT_DIR, name))
    .filter((file) => existsSync(file))
    .map(rel),
  cases: results,
  verdict: verdictOf(results),
};
const parsed = pilotReportSchema.safeParse(report);
if (!parsed.success) {
  for (const issue of parsed.error.issues) {
    console.error(`[pilot] reportSchema: ${issue.path.join('.')} — ${issue.message}`);
  }
  console.error('[pilot] generated report does not satisfy pilotReportSchema');
  process.exit(2);
}
const reportText = `${JSON.stringify(report, null, 2)}\n`;
mkdirSync(PILOT_REPORT_DIR, { recursive: true });
writeFileSync(path.join(REPORT_DIR, 'report.json'), reportText, 'utf8');
// 旧路径保留（G4 记录引用过），三份同一内容，避免读取方各自解析不同字段。
writeFileSync(path.join(REPORT_DIR, 'pilot-report.json'), reportText, 'utf8');
writeFileSync(path.join(PILOT_REPORT_DIR, 'report.json'), reportText, 'utf8');

console.log(
  `\n[pilot] ${passed.length} PASS · ${failed.length} FAIL · ${skipped.length} SKIP → ${report.verdict}`,
);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
