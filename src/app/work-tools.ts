import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { accessSync, createReadStream, constants as fsConstants, statSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { z } from 'zod';
import {
  CAPYAGENT_TOOL_VERSION,
  type Effect,
  effectSchema,
  MAX_APPROVAL_TTL_MS,
} from '../contracts/effect.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import {
  PROCESS_OUTPUT_LIMIT_BYTES,
  type ProcessRequest,
  type ProcessResult,
  redactSensitiveText,
  sanitizeProcessEnv,
  TOOL_FULL_OUTPUT_MAX_BYTES,
  type WorkTool,
} from '../contracts/host.js';
import type { ToolArtifactRef } from '../contracts/model.js';
import { canonicalJson, sha256Hex } from '../core/compiler/canonical.js';
import type {
  ArtifactStore,
  AuthorizationDecision,
  AuthorizationGate,
  Clock,
} from '../core/loop/ports.js';
import { formatProcessResult } from '../core/loop/tool-result.js';
import { assertSafeSegment, writeFileAtomic } from '../core/trace/fs-utils.js';

/**
 * Workspace tools (0.2.0, T14).
 *
 * A tool is built from authored source in an isolated staging directory,
 * tested, then published atomically under
 * `<workspace>/.capyagent/tools/<id>/<version>/` — never installed globally.
 * Every build/test/run/install/network/publish action is an exact `Effect`
 * authorized through T06 before any process or file effect. Reuse compares the
 * deterministic spec/tree/lock hashes and never re-runs the build. Rollback
 * switches the active version only when tracked outputs still match a
 * non-sensitive snapshot; later user edits require manual resolution.
 */

export type WorkToolFile = {
  readonly path: string;
  readonly content: string | Uint8Array;
  readonly mode?: number;
};

export type WorkToolDependency = {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly integrity?: string;
  readonly source?: string;
};

export type WorkToolSpec = {
  readonly id: string;
  /** Non-negative integer (numeric strings accepted at the boundary). */
  readonly version: number | string;
  readonly rootId?: string;
  readonly files?: readonly WorkToolFile[] | Readonly<Record<string, string>>;
  /** Optional workspace-relative directory copied as authored source. */
  readonly sourceDir?: string;
  readonly inputs?: readonly string[];
  readonly outputs?: readonly string[];
  readonly effects?: readonly string[];
  readonly testArgv: readonly string[];
  readonly runArgv: readonly string[];
  readonly buildArgv?: readonly string[];
  readonly installArgv?: readonly string[];
  readonly dependencies?: readonly WorkToolDependency[];
  /** Explicit lockfile content; otherwise a known lockfile in `files` is used. */
  readonly lockfile?: string;
  readonly networkOrigins?: readonly string[];
  readonly intent?: string;
};

export type WorkToolProcessRunner = (request: ProcessRequest) => Promise<ProcessResult>;

export type WorkToolStoreOptions = {
  readonly workspaceRoot: string;
  readonly rootId?: string;
  readonly authorization?: AuthorizationGate;
  /** Injected structured runner; composition wires `WindowsHost.runProcess`. */
  readonly runProcess: WorkToolProcessRunner;
  readonly artifacts?: ArtifactStore;
  readonly clock?: Clock;
  readonly runId?: string;
  readonly agentId?: string;
  readonly stepId?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowedExecutables?: readonly string[];
  readonly allowedLicenses?: readonly string[];
  readonly outputLimitBytes?: number;
  readonly maxOutputBytes?: number;
  readonly defaultTimeoutMs?: number;
  readonly killGraceMs?: number;
};

export type WorkToolVerifyResult = {
  readonly ok: boolean;
  readonly tool: WorkTool;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly summary: string;
  readonly testsTap: string;
  readonly artifact?: ToolArtifactRef;
};

export type WorkToolRunResult = {
  readonly tool: WorkTool;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly summary: string;
  readonly artifact?: ToolArtifactRef;
  readonly evidence: {
    readonly entryHash: string;
    readonly lockHash: string;
    readonly toolVersion: string;
    readonly artifact?: ToolArtifactRef;
  };
};

export type WorkToolRollbackResult = {
  readonly tool: WorkTool;
  readonly fromVersion: number | null;
  readonly toVersion: number;
};

/** Test failure carries the tail where the failing assertion lives. */
export class WorkToolBuildError extends CapyAgentError {
  readonly stage: 'install' | 'build' | 'test' | 'run';
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly tail: string;
  readonly testsTap: string;

  constructor(args: {
    readonly stage: 'install' | 'build' | 'test' | 'run';
    readonly message: string;
    readonly exitCode: number | null;
    readonly timedOut: boolean;
    readonly tail: string;
    readonly testsTap: string;
  }) {
    super(ERROR.WORKFLOW_ASSERTION_FAILED, args.message);
    this.name = 'WorkToolBuildError';
    this.stage = args.stage;
    this.exitCode = args.exitCode;
    this.timedOut = args.timedOut;
    this.tail = args.tail;
    this.testsTap = args.testsTap;
  }
}

/* --------------------------------------------------------------- contracts */

const METADATA_FILES: Readonly<Record<string, true>> = {
  'manifest.json': true,
  'tests.tap': true,
  'tree.json': true,
  'restore.json': true,
};

const DEFAULT_ALLOWED_LICENSES: Readonly<Record<string, true>> = {
  MIT: true,
  ISC: true,
  'BSD-2-Clause': true,
  'BSD-3-Clause': true,
  'Apache-2.0': true,
  '0BSD': true,
  'CC0-1.0': true,
  Unlicense: true,
  Zlib: true,
};

const PINNED_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const LOCKFILE_NAMES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
];

const TREE_FILE_SCHEMA = z.strictObject({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
});
type TreeFile = z.infer<typeof TREE_FILE_SCHEMA>;

const DEPENDENCY_SCHEMA = z.strictObject({
  name: z.string().min(1),
  version: z.string().min(1),
  license: z.string().min(1),
  integrity: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
});
type NormalizedDependency = z.infer<typeof DEPENDENCY_SCHEMA>;

const MANIFEST_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  version: z.number().int().nonnegative(),
  rootId: z.string().min(1),
  entryHash: z.string().regex(/^[0-9a-f]{64}$/),
  lockHash: z.string().regex(/^[0-9a-f]{64}$/),
  inputs: z.array(z.string().min(1)),
  outputs: z.array(z.string().min(1)),
  effects: z.array(z.string().min(1)),
  testArgv: z.array(z.string()),
  runArgv: z.array(z.string()),
  specHash: z.string().regex(/^[0-9a-f]{64}$/),
  files: z.array(TREE_FILE_SCHEMA),
  dependencies: z.array(DEPENDENCY_SCHEMA),
  lockfilePath: z.string().min(1).optional(),
});
type Manifest = z.infer<typeof MANIFEST_SCHEMA>;

const ACTIVE_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  version: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
});
type ActiveRecord = z.infer<typeof ACTIVE_SCHEMA>;

const RESTORE_OUTPUT_SCHEMA = z.strictObject({
  path: z.string().min(1),
  sha256: z.union([z.string().regex(/^[0-9a-f]{64}$/), z.null()]),
});

const RESTORE_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  fromVersion: z.number().int().nonnegative().nullable(),
  toVersion: z.number().int().nonnegative(),
  outputs: z.array(RESTORE_OUTPUT_SCHEMA),
  at: z.string().min(1),
});
type RestoreRecord = z.infer<typeof RESTORE_SCHEMA>;

type NormalizedFile = { readonly path: string; readonly content: Buffer };
type NormalizedSpec = {
  readonly id: string;
  readonly version: number;
  readonly rootId: string | undefined;
  readonly files: readonly NormalizedFile[];
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly effects: readonly string[];
  readonly testArgv: readonly string[];
  readonly runArgv: readonly string[];
  readonly buildArgv: readonly string[] | undefined;
  readonly installArgv: readonly string[] | undefined;
  readonly dependencies: readonly NormalizedDependency[];
  readonly lockfilePath: string | undefined;
  readonly networkOrigins: readonly string[];
};

type AuthorizedStep = {
  readonly name: 'network' | 'install' | 'build' | 'test' | 'publish' | 'run';
  readonly argv: readonly string[] | undefined;
  readonly effect: Effect;
  readonly decision: AuthorizationDecision;
  consumed: boolean;
};

function cancelled(message = 'work tool cancelled'): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_CANCELLED, message);
}

function invalid(message: string): CapyAgentError {
  return new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, message);
}

function pathEscape(message: string): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_PATH_ESCAPE, message, { detail: 'out_of_root' });
}

function assertLive(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw cancelled();
}

function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeVersion(value: number | string): number {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0) return value;
  } else if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  throw invalid(`work tool version must be a non-negative integer, got ${JSON.stringify(value)}`);
}

function normalizeRelativePath(input: unknown, label: string): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw invalid(`${label} must be a non-empty relative path`);
  }
  if (input.includes('\0')) throw pathEscape(`${label} contains NUL`);
  if (/^[A-Za-z]:[\\/]/.test(input) || input.startsWith('/') || input.startsWith('\\')) {
    throw pathEscape(`${label} must be relative: ${input}`);
  }
  const segments = input.split(/[\\/]+/);
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw pathEscape(`${label} escapes its root: ${input}`);
    }
  }
  return segments.join('/');
}

function normalizePathList(input: readonly string[] | undefined, label: string): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw invalid(`${label} must be an array`);
  const out: string[] = [];
  for (const item of input) {
    const normalized = normalizeRelativePath(item, label);
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function normalizeArgv(input: readonly string[] | undefined, label: string): string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw invalid(`${label} must be a non-empty string array`);
  }
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string' || item.includes('\0')) {
      throw invalid(`${label} contains an invalid argument`);
    }
    out.push(item);
  }
  if (out[0] === '') throw invalid(`${label} executable must not be empty`);
  return out;
}

function normalizeOptionalArgv(
  input: readonly string[] | undefined,
  label: string,
): string[] | undefined {
  if (input === undefined) return undefined;
  return normalizeArgv(input, label);
}

/**
 * Realpath of the nearest existing ancestor plus the remaining suffix, so a
 * not-yet-created output file can still be containment-checked in the same
 * canonical form as a realpath workspace root.
 */
async function canonicalizeExistingAncestor(target: string): Promise<string> {
  let probe = target;
  for (;;) {
    try {
      const real = await realpath(probe);
      const suffix = path.relative(probe, target);
      return suffix === '' ? real : path.join(real, suffix);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return target;
      probe = parent;
    }
  }
}

function relativeInside(base: string, target: string): string | undefined {
  const rel = path.relative(base, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return undefined;
  }
  return rel;
}

function resolveWorkspaceRelative(workspaceRoot: string, relPosix: string): string {
  const target = path.resolve(workspaceRoot, ...relPosix.split('/'));
  if (relativeInside(workspaceRoot, target) === undefined) {
    throw pathEscape(`path escapes workspace: ${relPosix}`);
  }
  return target;
}

function normalizeFiles(
  files: readonly WorkToolFile[] | Readonly<Record<string, string>> | undefined,
): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  if (files === undefined) return out;
  if (Array.isArray(files)) {
    for (const file of files) {
      if (file === null || typeof file !== 'object')
        throw invalid('work tool file entry is invalid');
      const rel = normalizeRelativePath(file.path, 'work tool file');
      if (METADATA_FILES[rel] === true) {
        throw invalid(`work tool file may not replace metadata: ${rel}`);
      }
      if (out.has(rel)) throw invalid(`duplicate work tool file: ${rel}`);
      if (typeof file.content === 'string') out.set(rel, Buffer.from(file.content, 'utf8'));
      else if (file.content instanceof Uint8Array) out.set(rel, Buffer.from(file.content));
      else throw invalid(`work tool file content must be string or bytes: ${rel}`);
    }
    return out;
  }
  if (typeof files !== 'object' || files === null)
    throw invalid('work tool files must be a list or map');
  for (const [rawPath, content] of Object.entries(files)) {
    const rel = normalizeRelativePath(rawPath, 'work tool file');
    if (METADATA_FILES[rel] === true) {
      throw invalid(`work tool file may not replace metadata: ${rel}`);
    }
    if (typeof content !== 'string')
      throw invalid(`work tool file content must be a string: ${rel}`);
    if (out.has(rel)) throw invalid(`duplicate work tool file: ${rel}`);
    out.set(rel, Buffer.from(content, 'utf8'));
  }
  return out;
}

async function readSourceDirectory(
  workspaceRoot: string,
  sourceDir: string,
): Promise<Map<string, Buffer>> {
  const rel = normalizeRelativePath(sourceDir, 'sourceDir');
  const root = resolveWorkspaceRelative(workspaceRoot, rel);
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    throw invalid(`sourceDir does not exist: ${sourceDir}`);
  }
  const workspaceReal = await realpath(workspaceRoot);
  if (relativeInside(workspaceReal, realRoot) === undefined)
    throw pathEscape('sourceDir escapes workspace');
  const rootStats = await lstat(realRoot);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw invalid(`sourceDir is not a directory: ${sourceDir}`);
  }
  const out = new Map<string, Buffer>();
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw pathEscape(`sourceDir contains symlink: ${entry.name}`);
      const absolute = path.join(directory, entry.name);
      const relativePosix = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(absolute, relativePosix);
      } else if (entry.isFile()) {
        const normalized = normalizeRelativePath(relativePosix, 'source file');
        if (METADATA_FILES[normalized] === true) continue;
        const info = await lstat(absolute);
        if (!info.isFile()) throw invalid(`source entry is not a regular file: ${relativePosix}`);
        out.set(normalized, await readFile(absolute));
      }
    }
  };
  await walk(realRoot, '');
  return out;
}

function normalizeDependencies(
  dependencies: readonly WorkToolDependency[] | undefined,
  allowed: Readonly<Record<string, true>>,
): NormalizedDependency[] {
  if (dependencies === undefined) return [];
  if (!Array.isArray(dependencies)) throw invalid('dependencies must be an array');
  const seen = new Set<string>();
  const out: NormalizedDependency[] = [];
  for (const dep of dependencies) {
    if (dep === null || typeof dep !== 'object') throw invalid('dependency entry is invalid');
    const name = typeof dep.name === 'string' ? dep.name.trim() : '';
    if (name === '' || name.includes('\0') || name.includes('\\')) {
      throw invalid(`dependency name is invalid: ${String(dep.name)}`);
    }
    if (seen.has(name)) throw invalid(`duplicate dependency: ${name}`);
    seen.add(name);
    if (typeof dep.version !== 'string' || !PINNED_VERSION.test(dep.version)) {
      throw invalid(
        `dependency ${name} must use an exact pinned version, got ${String(dep.version)}`,
      );
    }
    const license = typeof dep.license === 'string' ? dep.license.trim() : '';
    if (license === '' || allowed[license] !== true) {
      throw invalid(`dependency ${name} license is not allowed: ${license || '<missing>'}`);
    }
    out.push({
      name,
      version: dep.version,
      license,
      ...(dep.integrity === undefined ? {} : { integrity: dep.integrity }),
      ...(dep.source === undefined ? {} : { source: dep.source }),
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return out;
}

function lockHashOf(deps: readonly NormalizedDependency[], lockSha256: string | null): string {
  return sha256Hex(
    canonicalJson({
      dependencies: deps.map((dep) => ({
        name: dep.name,
        version: dep.version,
        license: dep.license,
        ...(dep.integrity === undefined ? {} : { integrity: dep.integrity }),
      })),
      lockfileSha256: lockSha256,
    }),
  );
}

function entryHashOf(
  files: readonly TreeFile[],
  testArgv: readonly string[],
  runArgv: readonly string[],
): string {
  return sha256Hex(
    canonicalJson({
      files: files.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes })),
      testArgv,
      runArgv,
    }),
  );
}

function specHashOf(spec: NormalizedSpec): string {
  const files = spec.files
    .map((file) => ({
      path: file.path,
      sha256: hashBytes(file.content),
      bytes: file.content.length,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return sha256Hex(
    canonicalJson({
      id: spec.id,
      version: spec.version,
      files,
      inputs: spec.inputs,
      outputs: spec.outputs,
      effects: spec.effects,
      testArgv: spec.testArgv,
      runArgv: spec.runArgv,
      buildArgv: spec.buildArgv ?? null,
      installArgv: spec.installArgv ?? null,
      dependencies: spec.dependencies,
      lockfilePath: spec.lockfilePath ?? null,
      networkOrigins: spec.networkOrigins,
    }),
  );
}

async function snapshotTree(
  root: string,
  options: { readonly excludeTopLevelMetadata: boolean },
): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (prefix === '' && options.excludeTopLevelMetadata && METADATA_FILES[entry.name] === true) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        throw new CapyAgentError(
          ERROR.STORE_CHECKSUM_MISMATCH,
          `tool tree contains a symlink: ${rel}`,
        );
      }
      if (entry.isDirectory()) {
        await walk(absolute, rel);
      } else if (entry.isFile()) {
        const info = await lstat(absolute);
        if (!info.isFile()) {
          throw new CapyAgentError(
            ERROR.STORE_CHECKSUM_MISMATCH,
            `tool tree contains a non-file: ${rel}`,
          );
        }
        const content = await readFile(absolute);
        out.push({ path: rel, sha256: hashBytes(content), bytes: content.length });
      }
    }
  };
  await walk(root, '');
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

function sameTree(a: readonly TreeFile[], b: readonly TreeFile[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (left.path !== right.path || left.sha256 !== right.sha256 || left.bytes !== right.bytes) {
      return false;
    }
  }
  return true;
}

function workToolOf(manifest: Manifest): WorkTool {
  return {
    id: manifest.id,
    version: manifest.version,
    rootId: manifest.rootId,
    entryHash: manifest.entryHash,
    lockHash: manifest.lockHash,
    inputs: [...manifest.inputs],
    outputs: [...manifest.outputs],
    effects: [...manifest.effects],
    testArgv: [...manifest.testArgv],
    runArgv: [...manifest.runArgv],
  };
}

async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJsonFile(target: string): Promise<unknown> {
  return JSON.parse(await readFile(target, 'utf8')) as unknown;
}

function makeTap(args: {
  readonly id: string;
  readonly version: number;
  readonly result: ProcessResult;
}): string {
  const fullStdout = args.result.full?.stdout ?? args.result.stdout;
  const fullStderr = args.result.full?.stderr ?? args.result.stderr;
  const cap = 128 * 1024;
  const capStream = (text: string): string =>
    text.length <= cap ? text : `…[truncated]…\n${text.slice(-cap)}`;
  const lines = [`TAP version 13`, `# work tool ${args.id}@${args.version}`];
  if (fullStdout.length > 0) lines.push(capStream(redactSensitiveText(fullStdout)));
  if (fullStderr.length > 0) lines.push(capStream(redactSensitiveText(fullStderr)));
  lines.push(
    `# exit=${args.result.exitCode ?? 'killed'} timedOut=${args.result.timedOut}${
      args.result.truncated ? ' truncated=true' : ''
    }`,
  );
  return `${lines.join('\n')}\n`;
}

function workToolTail(result: ProcessResult): string {
  return formatProcessResult(result).text;
}

/* --------------------------------------------------------- tool discovery */

export type DiscoveredTool = {
  readonly name: string;
  readonly realPath: string;
  readonly version?: string;
};

export type ToolchainDiscovery = {
  readonly node: DiscoveredTool | undefined;
  readonly npm: DiscoveredTool | undefined;
  readonly tsc: DiscoveredTool | undefined;
  readonly system: readonly DiscoveredTool[];
};

function findOnPath(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? '';
  const dirs = pathValue
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((entry) => entry.length > 0)
      : [''];
  for (const directory of dirs) {
    const base = path.isAbsolute(directory) ? directory : path.resolve(cwd, directory);
    for (const ext of exts) {
      const candidate = path.join(base, name + ext);
      try {
        requireSyncFile(candidate);
        return candidate;
      } catch {
        // Continue searching.
      }
    }
  }
  return undefined;
}

function requireSyncFile(candidate: string): void {
  if (!statSync(candidate).isFile()) throw new Error('not a file');
  if (process.platform !== 'win32') accessSync(candidate, fsConstants.X_OK);
}
/**
 * Discover already-installed Node/npm/TypeScript and common system tools before
 * authoring a tool. Missing tools are reported, never installed silently.
 */
export async function discoverToolchain(options: {
  readonly runProcess: WorkToolProcessRunner;
  readonly signal?: AbortSignal;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<ToolchainDiscovery> {
  const env = sanitizeProcessEnv(process.env, options.env ?? {});
  const cwd = options.cwd ?? process.cwd();
  const names = ['node', 'npm', 'tsc'] as const;
  const found: Partial<Record<(typeof names)[number], DiscoveredTool>> = {};
  for (const name of names) {
    assertLive(options.signal);
    const candidate = findOnPath(name, env, cwd);
    if (candidate === undefined) continue;
    const realPath = await realpath(candidate);
    let version: string | undefined;
    try {
      const result = await options.runProcess({
        exe: realPath,
        argv: ['--version'],
        cwd,
        env,
        // Generous: on Windows the first structured process may cold-start
        // powershell.exe and compile the JobObject helper before node runs.
        timeoutMs: 30_000,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      if (!result.cancelled && !result.timedOut && result.exitCode === 0) {
        version = result.stdout.trim().split('\n')[0]?.slice(0, 120);
      }
    } catch {
      // Discovery is best effort; a broken binary stays reported by path only.
    }
    found[name] = { name, realPath, ...(version === undefined ? {} : { version }) };
  }
  const systemNames = process.platform === 'win32' ? ['powershell', 'cmd'] : ['sh'];
  const system: DiscoveredTool[] = [];
  for (const name of systemNames) {
    const candidate = findOnPath(name, env, cwd);
    if (candidate !== undefined) system.push({ name, realPath: await realpath(candidate) });
  }
  return {
    node: found.node,
    npm: found.npm,
    tsc: found.tsc,
    system,
  };
}

/* ------------------------------------------------------- executable helpers */

function isRegularExecutable(candidate: string): boolean {
  try {
    requireSyncFile(candidate);
    return true;
  } catch {
    return false;
  }
}

async function resolveWorkExecutable(
  input: string,
  options: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly cwd: string;
    readonly allowedExecutables?: readonly string[];
  },
): Promise<string> {
  if (input.trim() === '' || input.includes('\0')) {
    throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, 'executable is empty', {
      detail: 'executable_not_allowed',
    });
  }
  const hasSeparator = input.includes('/') || input.includes('\\') || path.isAbsolute(input);
  let resolved: string;
  if (hasSeparator) {
    const candidate = path.isAbsolute(input) ? input : path.resolve(options.cwd, input);
    if (!isRegularExecutable(candidate)) {
      throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `executable not found: ${input}`, {
        detail: 'executable_not_allowed',
      });
    }
    resolved = await realpath(candidate);
  } else {
    const found = findOnPath(input, options.env, options.cwd);
    if (found === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `executable not found: ${input}`, {
        detail: 'executable_not_allowed',
      });
    }
    resolved = await realpath(found);
  }
  if (process.platform === 'win32' && /\.(?:bat|cmd|ps1|vbs|js|wsf)$/i.test(resolved)) {
    throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `shell shim refused: ${input}`, {
      detail: 'executable_not_allowed',
    });
  }
  if (options.allowedExecutables !== undefined) {
    if (options.allowedExecutables.length === 0) {
      throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `executable not allowed: ${input}`, {
        detail: 'executable_not_allowed',
      });
    }
    let allowed = false;
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    for (const entry of options.allowedExecutables) {
      const trimmed = entry.trim();
      if (trimmed === '') continue;
      if (!trimmed.includes('/') && !trimmed.includes('\\')) {
        if (trimmed.toLowerCase() === path.basename(resolved).toLowerCase()) {
          allowed = true;
          break;
        }
        continue;
      }
      const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(options.cwd, trimmed);
      try {
        const real = await realpath(candidate);
        if ((process.platform === 'win32' ? real.toLowerCase() : real) === key) {
          allowed = true;
          break;
        }
      } catch {
        // Not this entry.
      }
    }
    if (!allowed) {
      throw new CapyAgentError(ERROR.DEVICE_COMMAND_REFUSED, `executable not allowed: ${input}`, {
        detail: 'executable_not_allowed',
      });
    }
  }
  return resolved;
}

/* ------------------------------------------------------------------ store */

export class WorkToolStore {
  private readonly options: WorkToolStoreOptions;
  private readonly clock: Clock;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly executableHashes = new Map<
    string,
    { size: number; mtimeMs: number; hash: string }
  >();
  private workspaceCanonical: string | undefined;

  constructor(options: WorkToolStoreOptions) {
    if (typeof options?.workspaceRoot !== 'string' || options.workspaceRoot.trim() === '') {
      throw invalid('workspaceRoot is required');
    }
    if (typeof options.runProcess !== 'function') {
      throw invalid('runProcess port is required');
    }
    this.options = options;
    this.clock = options.clock ?? { now: () => Date.now() };
  }

  private processEnv(): Record<string, string> {
    return sanitizeProcessEnv(process.env, this.options.env ?? {});
  }

  private async ensureWorkspace(): Promise<{
    canonical: string;
    rootId: string;
    toolsRoot: string;
  }> {
    if (this.workspaceCanonical === undefined) {
      let info: Stats;
      try {
        info = await stat(this.options.workspaceRoot);
      } catch {
        throw invalid(`workspace root does not exist: ${this.options.workspaceRoot}`);
      }
      if (!info.isDirectory())
        throw invalid(`workspace root is not a directory: ${this.options.workspaceRoot}`);
      this.workspaceCanonical = await realpath(this.options.workspaceRoot);
    }
    const canonical = this.workspaceCanonical;
    const rootId = this.options.rootId ?? sha256Hex(canonical).slice(0, 16);
    const toolsRoot = path.join(canonical, '.capyagent', 'tools');
    return { canonical, rootId, toolsRoot };
  }

  private async assertInsideWorkspace(canonical: string, target: string): Promise<void> {
    const rel = relativeInside(canonical, target);
    if (rel === undefined) throw pathEscape(`path escapes workspace: ${target}`);
    let probe = target;
    for (;;) {
      try {
        const real = await realpath(probe);
        const suffix = path.relative(probe, target);
        const joined = suffix === '' ? real : path.join(real, suffix);
        if (relativeInside(canonical, joined) === undefined) {
          throw pathEscape(`path resolves outside workspace: ${target}`);
        }
        return;
      } catch (error) {
        if (error instanceof CapyAgentError) throw error;
        const parent = path.dirname(probe);
        if (parent === probe) throw pathEscape(`path has no existing ancestor: ${target}`);
        probe = parent;
      }
    }
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }

  private async normalizeSpec(spec: WorkToolSpec): Promise<NormalizedSpec> {
    if (spec === null || typeof spec !== 'object') throw invalid('work tool spec is required');
    const id = typeof spec.id === 'string' ? spec.id : '';
    assertSafeSegment(id, 'work tool id');
    const version = normalizeVersion(spec.version);
    const workspace = await this.ensureWorkspace();
    if (
      this.options.rootId !== undefined &&
      spec.rootId !== undefined &&
      spec.rootId !== this.options.rootId
    ) {
      throw invalid('work tool rootId does not match the workspace');
    }
    const rootId = spec.rootId ?? this.options.rootId;
    if (rootId !== undefined && (typeof rootId !== 'string' || rootId.trim() === '')) {
      throw invalid('work tool rootId must be a non-empty string');
    }

    const fileMap = normalizeFiles(spec.files);
    if (spec.sourceDir !== undefined) {
      const sourceFiles = await readSourceDirectory(workspace.canonical, spec.sourceDir);
      for (const [filePath, content] of sourceFiles) {
        if (!fileMap.has(filePath)) fileMap.set(filePath, content);
      }
    }
    if (spec.lockfile !== undefined && typeof spec.lockfile !== 'string') {
      throw invalid('lockfile must be a string');
    }
    let lockfilePath: string | undefined;
    let existingLockContent: string | undefined;
    for (const candidate of LOCKFILE_NAMES) {
      const content = fileMap.get(candidate);
      if (content !== undefined) {
        lockfilePath = candidate;
        existingLockContent = content.toString('utf8');
        break;
      }
    }
    if (spec.lockfile !== undefined) {
      if (existingLockContent !== undefined && existingLockContent !== spec.lockfile) {
        throw invalid(`lockfile content differs from ${lockfilePath}`);
      }
      if (existingLockContent === undefined) {
        lockfilePath = 'package-lock.json';
        fileMap.set(lockfilePath, Buffer.from(spec.lockfile, 'utf8'));
      }
    }

    const allowedLicenses = this.options.allowedLicenses
      ? Object.fromEntries(this.options.allowedLicenses.map((license) => [license, true as const]))
      : DEFAULT_ALLOWED_LICENSES;
    const dependencies = normalizeDependencies(spec.dependencies, allowedLicenses);
    if (dependencies.length > 0 && lockfilePath === undefined) {
      throw invalid('dependencies require a lockfile');
    }

    const inputs = normalizePathList(spec.inputs, 'inputs');
    const outputs = normalizePathList(spec.outputs, 'outputs');
    for (const output of outputs) {
      if (output === '.capyagent' || output.startsWith('.capyagent/')) {
        throw pathEscape(`output may not write into .capyagent: ${output}`);
      }
      const target = resolveWorkspaceRelative(workspace.canonical, output);
      await this.assertInsideWorkspace(workspace.canonical, target);
    }
    for (const input of inputs) {
      const target = resolveWorkspaceRelative(workspace.canonical, input);
      await this.assertInsideWorkspace(workspace.canonical, target);
    }

    const testArgv = normalizeArgv(spec.testArgv, 'testArgv');
    const runArgv = normalizeArgv(spec.runArgv, 'runArgv');
    const buildArgv = normalizeOptionalArgv(spec.buildArgv, 'buildArgv');
    const installArgv = normalizeOptionalArgv(spec.installArgv, 'installArgv');
    const declaredEffects = Array.isArray(spec.effects)
      ? spec.effects.filter(
          (effect): effect is string => typeof effect === 'string' && effect.trim() !== '',
        )
      : [];
    const networkOrigins = Array.isArray(spec.networkOrigins)
      ? spec.networkOrigins.filter(
          (origin): origin is string => typeof origin === 'string' && origin.trim() !== '',
        )
      : [];

    const files = [...fileMap.entries()]
      .map(([filePath, content]) => ({ path: filePath, content }))
      .sort((a, b) => a.path.localeCompare(b.path));

    return {
      id,
      version,
      rootId,
      files,
      inputs,
      outputs,
      effects: [...new Set(declaredEffects)],
      testArgv,
      runArgv,
      buildArgv,
      installArgv,
      dependencies,
      lockfilePath,
      networkOrigins,
    };
  }

  private async hashExecutable(realPath: string): Promise<string> {
    const info = await stat(realPath);
    const cached = this.executableHashes.get(realPath);
    if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      return cached.hash;
    }
    const hash = createHash('sha256');
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const stream = createReadStream(realPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (error) => reject(error));
    stream.on('end', () => resolve(hash.digest('hex')));
    const digest = await promise;
    this.executableHashes.set(realPath, { size: info.size, mtimeMs: info.mtimeMs, hash: digest });
    return digest;
  }

  private async makeCommandEffect(args: {
    readonly workspace: string;
    readonly id: string;
    readonly version: number;
    readonly operation: 'install' | 'build' | 'test' | 'run';
    readonly argv: readonly string[];
    readonly cwd: string;
  }): Promise<Effect> {
    const env = this.processEnv();
    const cwdRealPath = await realpath(args.cwd);
    const exeRealPath = await resolveWorkExecutable(args.argv[0]!, {
      env,
      cwd: cwdRealPath,
      ...(this.options.allowedExecutables === undefined
        ? {}
        : { allowedExecutables: this.options.allowedExecutables }),
    });
    const exeHash = await this.hashExecutable(exeRealPath);
    const argv = args.argv.slice(1);
    const envDigest = sha256Hex(canonicalJson(env));
    const normalizedArgsHash = sha256Hex(
      canonicalJson({
        operation: args.operation,
        id: args.id,
        version: args.version,
        exeRealPath,
        argv,
        cwdRealPath,
        envDigest,
      }),
    );
    const now = this.clock.now();
    return effectSchema.parse({
      id: `workt-${args.id}-${args.version}-${args.operation}-${normalizedArgsHash.slice(0, 12)}`,
      runId: this.options.runId ?? 'work',
      agentId: this.options.agentId ?? 'main',
      stepId: this.options.stepId ?? `work-tool-${args.id}-${args.version}-${args.operation}`,
      kind: 'runProgram',
      resource: exeRealPath,
      normalizedArgsHash,
      scopeRev: this.options.authorization?.scopeRev ?? 0,
      risk: 'dangerous',
      expiresAt: new Date(now + MAX_APPROVAL_TTL_MS).toISOString(),
      workspace: args.workspace,
      exeRealPath,
      exeHash,
      argv,
      cwdRealPath,
      envDigest,
      toolVersion: CAPYAGENT_TOOL_VERSION,
      intent: `work tool ${args.id}@${args.version} ${args.operation}`,
      target: `${exeRealPath} @ ${cwdRealPath}`,
      reversible: false,
    });
  }

  private async makeNetworkEffect(args: {
    readonly workspace: string;
    readonly id: string;
    readonly version: number;
    readonly resource: string;
    readonly origins: readonly string[];
  }): Promise<Effect> {
    const env = this.processEnv();
    const envDigest = sha256Hex(canonicalJson(env));
    const normalizedArgsHash = sha256Hex(
      canonicalJson({
        operation: 'network',
        id: args.id,
        version: args.version,
        resource: args.resource,
        origins: args.origins,
      }),
    );
    const now = this.clock.now();
    return effectSchema.parse({
      id: `workt-${args.id}-${args.version}-network-${normalizedArgsHash.slice(0, 12)}`,
      runId: this.options.runId ?? 'work',
      agentId: this.options.agentId ?? 'main',
      stepId: this.options.stepId ?? `work-tool-${args.id}-${args.version}-network`,
      kind: 'network',
      resource: args.resource,
      normalizedArgsHash,
      scopeRev: this.options.authorization?.scopeRev ?? 0,
      risk: 'dangerous',
      expiresAt: new Date(now + MAX_APPROVAL_TTL_MS).toISOString(),
      workspace: args.workspace,
      cwdRealPath: args.workspace,
      envDigest,
      toolVersion: CAPYAGENT_TOOL_VERSION,
      intent: `work tool ${args.id}@${args.version} network`,
      target: args.resource,
      reversible: false,
    });
  }

  private async makePublishEffect(args: {
    readonly workspace: string;
    readonly id: string;
    readonly version: number;
    readonly targetDir: string;
    readonly specHash: string;
  }): Promise<Effect> {
    const env = this.processEnv();
    const envDigest = sha256Hex(canonicalJson(env));
    const normalizedArgsHash = sha256Hex(
      canonicalJson({
        operation: 'publish',
        id: args.id,
        version: args.version,
        targetDir: args.targetDir,
        specHash: args.specHash,
      }),
    );
    const now = this.clock.now();
    return effectSchema.parse({
      id: `workt-${args.id}-${args.version}-publish-${normalizedArgsHash.slice(0, 12)}`,
      runId: this.options.runId ?? 'work',
      agentId: this.options.agentId ?? 'main',
      stepId: this.options.stepId ?? `work-tool-${args.id}-${args.version}-publish`,
      kind: 'writeFile',
      resource: args.targetDir,
      normalizedArgsHash,
      scopeRev: this.options.authorization?.scopeRev ?? 0,
      risk: 'reversible',
      expiresAt: new Date(now + MAX_APPROVAL_TTL_MS).toISOString(),
      workspace: args.workspace,
      cwdRealPath: args.workspace,
      envDigest,
      toolVersion: CAPYAGENT_TOOL_VERSION,
      intent: `publish work tool ${args.id}@${args.version}`,
      target: args.targetDir,
      reversible: true,
    });
  }

  private async authorizeEffect(
    effect: Effect,
    signal: AbortSignal | undefined,
  ): Promise<AuthorizationDecision> {
    assertLive(signal);
    const gate = this.options.authorization;
    if (gate === undefined || typeof gate.authorizeEffect !== 'function') {
      throw new CapyAgentError(
        ERROR.AUTHORIZATION_REQUIRED,
        `work tool ${effect.kind} requires authorization`,
        { detail: 'dangerous_step_unconfirmed' },
      );
    }
    const decision = await gate.authorizeEffect(effect, signal ?? new AbortController().signal);
    assertLive(signal);
    if (!decision.granted) {
      throw new CapyAgentError(
        ERROR.AUTHORIZATION_REQUIRED,
        `work tool ${effect.kind} denied${decision.reason === undefined ? '' : `: ${decision.reason}`}`,
        { detail: 'dangerous_step_unconfirmed' },
      );
    }
    return decision;
  }

  private consumeStep(step: AuthorizedStep): void {
    if (step.consumed) return;
    step.consumed = true;
    const gate = this.options.authorization;
    if (gate === undefined || typeof gate.consumeEffect !== 'function') return;
    const grantId = step.decision.grantId;
    if (grantId === undefined) {
      throw new CapyAgentError(
        ERROR.AUTHORIZATION_REQUIRED,
        `work tool ${step.name} grant is missing its receipt`,
        { detail: 'dangerous_step_unconfirmed' },
      );
    }
    try {
      gate.consumeEffect(grantId, step.effect);
    } catch (error) {
      if (error instanceof CapyAgentError) throw error;
      throw new CapyAgentError(
        ERROR.AUTHORIZATION_REQUIRED,
        `work tool ${step.name} grant is stale or revoked`,
        { cause: error, detail: 'dangerous_step_unconfirmed' },
      );
    }
  }

  private async authorizeAll(
    steps: readonly {
      readonly name: AuthorizedStep['name'];
      readonly argv: readonly string[] | undefined;
      readonly effect: Effect;
    }[],
    signal: AbortSignal | undefined,
  ): Promise<AuthorizedStep[]> {
    const out: AuthorizedStep[] = [];
    for (const step of steps) {
      const decision = await this.authorizeEffect(step.effect, signal);
      out.push({ ...step, decision, consumed: false });
    }
    return out;
  }

  private async writeStagingFiles(staging: string, spec: NormalizedSpec): Promise<void> {
    for (const file of spec.files) {
      const target = path.resolve(staging, ...file.path.split('/'));
      if (relativeInside(staging, target) === undefined) {
        throw pathEscape(`work tool file escapes staging: ${file.path}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.content);
    }
  }

  private async copyToolTree(sourceDir: string, targetDir: string): Promise<void> {
    await rm(targetDir, { recursive: true, force: true });
    await mkdir(targetDir, { recursive: true });
    const walk = async (directory: string, prefix: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (prefix === '' && METADATA_FILES[entry.name] === true) continue;
        if (entry.isSymbolicLink()) {
          throw new CapyAgentError(
            ERROR.STORE_CHECKSUM_MISMATCH,
            `tool tree contains a symlink: ${entry.name}`,
          );
        }
        const source = path.join(directory, entry.name);
        const destination = path.join(targetDir, prefix, entry.name);
        if (entry.isDirectory()) {
          await mkdir(destination, { recursive: true });
          await walk(source, path.join(prefix, entry.name));
        } else if (entry.isFile()) {
          await mkdir(path.dirname(destination), { recursive: true });
          await copyFile(source, destination);
        }
      }
    };
    await walk(sourceDir, '');
  }

  private async readManifest(id: string, version: number, toolsRoot: string): Promise<Manifest> {
    const target = path.join(toolsRoot, id, String(version), 'manifest.json');
    let raw: unknown;
    try {
      raw = await readJsonFile(target);
    } catch (error) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `work tool ${id}@${version} is not built`,
        { cause: error },
      );
    }
    const parsed = MANIFEST_SCHEMA.safeParse(raw);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `work tool ${id}@${version} manifest is invalid`,
        { cause: parsed.error },
      );
    }
    const manifest = parsed.data;
    if (manifest.id !== id || manifest.version !== version) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        'work tool manifest identity mismatch',
      );
    }
    return manifest;
  }

  private async verifyTree(
    toolsRoot: string,
    manifest: Manifest,
    expectedRootId: string | undefined,
  ): Promise<Manifest> {
    if (expectedRootId !== undefined && manifest.rootId !== expectedRootId) {
      throw new CapyAgentError(ERROR.STORE_CHECKSUM_MISMATCH, 'work tool rootId mismatch');
    }
    const dir = path.join(toolsRoot, manifest.id, String(manifest.version));
    const files = await snapshotTree(dir, { excludeTopLevelMetadata: true });
    if (!sameTree(files, manifest.files)) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `work tool ${manifest.id}@${manifest.version} files changed after build`,
      );
    }
    const entryHash = entryHashOf(files, manifest.testArgv, manifest.runArgv);
    if (entryHash !== manifest.entryHash) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `work tool ${manifest.id}@${manifest.version} entry hash mismatch`,
      );
    }
    const lockFile =
      manifest.lockfilePath === undefined
        ? undefined
        : files.find((file) => file.path === manifest.lockfilePath);
    if (manifest.lockfilePath !== undefined && lockFile === undefined) {
      throw new CapyAgentError(ERROR.STORE_CHECKSUM_MISMATCH, 'work tool lockfile is missing');
    }
    const expectedLock = lockHashOf(manifest.dependencies, lockFile?.sha256 ?? null);
    if (expectedLock !== manifest.lockHash) {
      throw new CapyAgentError(ERROR.STORE_CHECKSUM_MISMATCH, 'work tool lock hash mismatch');
    }
    return manifest;
  }

  private async loadVerified(
    id: string,
    versionInput: number | string,
    workspace: { canonical: string; rootId: string; toolsRoot: string },
  ): Promise<{ manifest: Manifest; tool: WorkTool; versionDir: string }> {
    const version = normalizeVersion(versionInput);
    const manifest = await this.readManifest(id, version, workspace.toolsRoot);
    await this.verifyTree(workspace.toolsRoot, manifest, this.options.rootId);
    return {
      manifest,
      tool: workToolOf(manifest),
      versionDir: path.join(workspace.toolsRoot, id, String(version)),
    };
  }

  private async readActive(idDir: string): Promise<ActiveRecord | undefined> {
    try {
      const raw = await readJsonFile(path.join(idDir, 'active.json'));
      const parsed = ACTIVE_SCHEMA.safeParse(raw);
      if (!parsed.success) {
        throw new CapyAgentError(
          ERROR.STORE_CHECKSUM_MISMATCH,
          'work tool active record is invalid',
        );
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof CapyAgentError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private async readRestore(idDir: string): Promise<RestoreRecord> {
    let raw: unknown;
    try {
      raw = await readJsonFile(path.join(idDir, 'restore.json'));
    } catch (error) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        'work tool has no rollback snapshot',
        {
          cause: error,
        },
      );
    }
    const parsed = RESTORE_SCHEMA.safeParse(raw);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        'work tool rollback snapshot is invalid',
        {
          cause: parsed.error,
        },
      );
    }
    return parsed.data;
  }

  private async outputHashes(
    workspace: string,
    outputs: readonly string[],
  ): Promise<RestoreRecord['outputs']> {
    const out: { path: string; sha256: string | null }[] = [];
    for (const output of [...new Set(outputs)].sort()) {
      const target = resolveWorkspaceRelative(workspace, output);
      try {
        const info = await lstat(target);
        if (info.isSymbolicLink() || !info.isFile()) {
          throw pathEscape(`work tool output is not a regular file: ${output}`);
        }
        const content = await readFile(target);
        out.push({ path: output, sha256: hashBytes(content) });
      } catch (error) {
        if (error instanceof CapyAgentError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          out.push({ path: output, sha256: null });
          continue;
        }
        throw error;
      }
    }
    return out;
  }

  private async runCommand(args: {
    readonly argv: readonly string[];
    readonly cwd: string;
    readonly signal: AbortSignal | undefined;
  }): Promise<ProcessResult> {
    assertLive(args.signal);
    const env = this.processEnv();
    const timeoutMs = Math.min(this.options.defaultTimeoutMs ?? 120_000, 120_000);
    return this.options.runProcess({
      exe: args.argv[0]!,
      argv: args.argv.slice(1),
      cwd: args.cwd,
      env,
      timeoutMs,
      outputLimitBytes: this.options.outputLimitBytes ?? PROCESS_OUTPUT_LIMIT_BYTES,
      fullOutputLimitBytes: this.options.maxOutputBytes ?? TOOL_FULL_OUTPUT_MAX_BYTES,
      ...(args.signal === undefined ? {} : { signal: args.signal }),
    });
  }

  async buildTool(specInput: WorkToolSpec, signal?: AbortSignal): Promise<WorkTool> {
    assertLive(signal);
    const spec = await this.normalizeSpec(specInput);
    return this.withLock(spec.id, async () => {
      assertLive(signal);
      const workspace = await this.ensureWorkspace();
      const rootId = spec.rootId ?? workspace.rootId;
      if (this.options.rootId !== undefined && rootId !== this.options.rootId) {
        throw invalid('work tool rootId does not match the workspace');
      }
      const idDir = path.join(workspace.toolsRoot, spec.id);
      const versionDir = path.join(idDir, String(spec.version));
      const staging = path.join(idDir, `.staging-${spec.version}`);
      const specHash = specHashOf(spec);

      // Existing version: reuse only when the immutable spec and tree match.
      try {
        const existingManifest = await this.readManifest(
          spec.id,
          spec.version,
          workspace.toolsRoot,
        );
        await this.verifyTree(workspace.toolsRoot, existingManifest, this.options.rootId);
        if (existingManifest.specHash !== specHash) {
          throw new CapyAgentError(
            ERROR.STORE_CHECKSUM_MISMATCH,
            `work tool ${spec.id}@${spec.version} already exists with different source; bump version`,
          );
        }
        return workToolOf(existingManifest);
      } catch (error) {
        if (error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND) {
          // Not built yet, unless a partial directory was left behind.
          const exists = await stat(versionDir)
            .then(() => true)
            .catch(() => false);
          if (exists) {
            throw new CapyAgentError(
              ERROR.STORE_CHECKSUM_MISMATCH,
              `work tool ${spec.id}@${spec.version} directory exists without a valid manifest`,
            );
          }
        } else if (error instanceof CapyAgentError) {
          throw error;
        } else {
          throw error;
        }
      }

      const active = await this.readActive(idDir);
      let previousManifest: Manifest | undefined;
      if (active !== undefined) {
        try {
          previousManifest = await this.readManifest(spec.id, active.version, workspace.toolsRoot);
        } catch {
          previousManifest = undefined;
        }
      }

      await this.assertInsideWorkspace(workspace.canonical, idDir);
      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true });
      let published = false;
      try {
        const steps: {
          name: AuthorizedStep['name'];
          argv: readonly string[] | undefined;
          effect: Effect;
        }[] = [];
        if (spec.installArgv !== undefined || spec.networkOrigins.length > 0) {
          const origins =
            spec.networkOrigins.length > 0 ? spec.networkOrigins : ['package-install'];
          for (const origin of origins) {
            steps.push({
              name: 'network',
              argv: undefined,
              effect: await this.makeNetworkEffect({
                workspace: workspace.canonical,
                id: spec.id,
                version: spec.version,
                resource: origin,
                origins,
              }),
            });
          }
        }
        if (spec.installArgv !== undefined) {
          steps.push({
            name: 'install',
            argv: spec.installArgv,
            effect: await this.makeCommandEffect({
              workspace: workspace.canonical,
              id: spec.id,
              version: spec.version,
              operation: 'install',
              argv: spec.installArgv,
              cwd: staging,
            }),
          });
        }
        if (spec.buildArgv !== undefined) {
          steps.push({
            name: 'build',
            argv: spec.buildArgv,
            effect: await this.makeCommandEffect({
              workspace: workspace.canonical,
              id: spec.id,
              version: spec.version,
              operation: 'build',
              argv: spec.buildArgv,
              cwd: staging,
            }),
          });
        }
        steps.push({
          name: 'test',
          argv: spec.testArgv,
          effect: await this.makeCommandEffect({
            workspace: workspace.canonical,
            id: spec.id,
            version: spec.version,
            operation: 'test',
            argv: spec.testArgv,
            cwd: staging,
          }),
        });
        steps.push({
          name: 'publish',
          argv: undefined,
          effect: await this.makePublishEffect({
            workspace: workspace.canonical,
            id: spec.id,
            version: spec.version,
            targetDir: versionDir,
            specHash,
          }),
        });

        const authorized = await this.authorizeAll(steps, signal);
        await this.writeStagingFiles(staging, spec);
        let testResult: ProcessResult | undefined;
        let testsTap = '';
        for (let index = 0; index < authorized.length; index += 1) {
          assertLive(signal);
          const step = authorized[index]!;
          if (step.name === 'publish') continue;
          this.consumeStep(step);
          if (step.name === 'network') continue;
          const argv = step.argv;
          if (argv === undefined) throw invalid(`work tool step ${step.name} has no argv`);
          const result = await this.runCommand({ argv, cwd: staging, signal });
          if (signal?.aborted === true || result.cancelled) throw cancelled();
          if (step.name === 'test') {
            testResult = result;
            testsTap = makeTap({ id: spec.id, version: spec.version, result });
          }
          if (result.timedOut || result.exitCode !== 0) {
            const tail = workToolTail(result);
            throw new WorkToolBuildError({
              stage: step.name,
              message: `work tool ${spec.id}@${spec.version} ${step.name} failed${
                result.timedOut ? ' (timeout)' : ` (exit=${result.exitCode ?? 'killed'})`
              }\n${tail}`,
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              tail,
              testsTap,
            });
          }
        }
        if (testResult === undefined) throw invalid('work tool test step did not run');

        const files = await snapshotTree(staging, { excludeTopLevelMetadata: true });
        const entryHash = entryHashOf(files, spec.testArgv, spec.runArgv);
        const lockFile = files.find((file) => file.path === spec.lockfilePath);
        const lockHash = lockHashOf(spec.dependencies, lockFile?.sha256 ?? null);
        const effects = [
          ...new Set([
            ...spec.effects,
            'runProgram',
            'writeFile',
            ...(spec.networkOrigins.length > 0 || spec.installArgv !== undefined
              ? ['network']
              : []),
          ]),
        ];
        const manifest: Manifest = {
          schemaVersion: 1,
          id: spec.id,
          version: spec.version,
          rootId,
          entryHash,
          lockHash,
          inputs: [...spec.inputs],
          outputs: [...spec.outputs],
          effects,
          testArgv: [...spec.testArgv],
          runArgv: [...spec.runArgv],
          specHash,
          files,
          dependencies: [...spec.dependencies],
          ...(spec.lockfilePath === undefined ? {} : { lockfilePath: spec.lockfilePath }),
        };
        const previousOutputs = previousManifest?.outputs ?? [];
        const restore: RestoreRecord = {
          schemaVersion: 1,
          id: spec.id,
          fromVersion: previousManifest?.version ?? null,
          toVersion: spec.version,
          outputs: await this.outputHashes(workspace.canonical, [
            ...previousOutputs,
            ...spec.outputs,
          ]),
          at: new Date(this.clock.now()).toISOString(),
        };
        const publishStep = authorized.find((step) => step.name === 'publish');
        if (publishStep === undefined) throw invalid('work tool publish step missing');
        this.consumeStep(publishStep);
        await writeJsonAtomic(path.join(staging, 'manifest.json'), manifest);
        await writeJsonAtomic(path.join(staging, 'tree.json'), {
          schemaVersion: 1,
          id: spec.id,
          version: spec.version,
          rootId,
          entryHash,
          lockHash,
          files,
        });
        await writeJsonAtomic(path.join(staging, 'restore.json'), restore);
        await writeFileAtomic(path.join(staging, 'tests.tap'), testsTap);

        await mkdir(idDir, { recursive: true });
        await this.assertInsideWorkspace(workspace.canonical, idDir);
        await rename(staging, versionDir);
        published = true;
        await writeJsonAtomic(path.join(idDir, 'restore.json'), restore);
        await writeJsonAtomic(path.join(idDir, 'active.json'), {
          schemaVersion: 1,
          id: spec.id,
          version: spec.version,
          updatedAt: new Date(this.clock.now()).toISOString(),
        });
        return workToolOf(manifest);
      } finally {
        if (!published) {
          await rm(staging, { recursive: true, force: true }).catch(() => undefined);
          await rmdir(idDir).catch(() => undefined);
          await rmdir(workspace.toolsRoot).catch(() => undefined);
        }
      }
    });
  }

  private async runTestStep(args: {
    readonly manifest: Manifest;
    readonly workspace: { canonical: string; rootId: string; toolsRoot: string };
    readonly signal: AbortSignal | undefined;
  }): Promise<ProcessResult> {
    const verifyDir = path.join(
      args.workspace.toolsRoot,
      args.manifest.id,
      `.verify-${args.manifest.version}`,
    );
    const versionDir = path.join(
      args.workspace.toolsRoot,
      args.manifest.id,
      String(args.manifest.version),
    );
    await rm(verifyDir, { recursive: true, force: true });
    await mkdir(verifyDir, { recursive: true });
    try {
      await this.copyToolTree(versionDir, verifyDir);
      const effect = await this.makeCommandEffect({
        workspace: args.workspace.canonical,
        id: args.manifest.id,
        version: args.manifest.version,
        operation: 'test',
        argv: args.manifest.testArgv,
        cwd: verifyDir,
      });
      const decision = await this.authorizeEffect(effect, args.signal);
      const step: AuthorizedStep = {
        name: 'test',
        argv: args.manifest.testArgv,
        effect,
        decision,
        consumed: false,
      };
      this.consumeStep(step);
      const result = await this.runCommand({
        argv: args.manifest.testArgv,
        cwd: verifyDir,
        signal: args.signal,
      });
      if (args.signal?.aborted === true || result.cancelled) throw cancelled();
      return result;
    } finally {
      await rm(verifyDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async verifyTool(
    id: string,
    version: number | string,
    signal?: AbortSignal,
  ): Promise<WorkToolVerifyResult> {
    assertLive(signal);
    assertSafeSegment(id, 'work tool id');
    const normalizedVersion = normalizeVersion(version);
    return this.withLock(id, async () => {
      assertLive(signal);
      const workspace = await this.ensureWorkspace();
      const { manifest, tool, versionDir } = await this.loadVerified(
        id,
        normalizedVersion,
        workspace,
      );
      const result = await this.runTestStep({ manifest, workspace, signal });
      const testsTap = makeTap({ id, version: normalizedVersion, result });
      await writeFileAtomic(path.join(versionDir, 'tests.tap'), testsTap);
      const summary = workToolTail(result);
      let artifact: ToolArtifactRef | undefined;
      if (this.options.artifacts !== undefined) {
        artifact = await this.options.artifacts.put({
          runId: this.options.runId ?? 'work',
          stepId: this.options.stepId ?? `work-tool-${id}-${normalizedVersion}-verify`,
          name: `work-tool-${id}-${normalizedVersion}-verify.json`,
          content: JSON.stringify({ tool, result, testsTap }),
        });
      }
      return {
        ok: !result.timedOut && result.exitCode === 0 && !result.cancelled,
        tool,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        cancelled: result.cancelled,
        summary,
        testsTap,
        ...(artifact === undefined ? {} : { artifact }),
      };
    });
  }

  private async validateRunArgs(
    args: readonly string[],
    workspace: string,
    versionDir: string,
  ): Promise<void> {
    const versionReal = await realpath(versionDir);
    for (const arg of args) {
      if (typeof arg !== 'string' || arg.includes('\0'))
        throw invalid('run arguments must be strings');
      if (/^[\\/]{2}[.?][\\/]/.test(arg))
        throw pathEscape(`run argument uses a device path: ${arg}`);
      const looksLikePath =
        path.isAbsolute(arg) ||
        /^[A-Za-z]:[\\/]/.test(arg) ||
        arg.includes('/') ||
        arg.includes('\\') ||
        arg === '..' ||
        arg.startsWith('../');
      if (!looksLikePath) continue;
      let target: string;
      if (path.isAbsolute(arg) || /^[A-Za-z]:[\\/]/.test(arg)) {
        target = path.resolve(arg);
      } else {
        target = path.resolve(workspace, arg);
      }
      // Compare in canonical form on both sides: workspace/versionReal are
      // realpaths (long form on Windows) while the argument may carry an
      // 8.3 short name (RUNNER~1) or a symlink/junction. Canonicalizing the
      // nearest existing ancestor also refuses links that leave the fence.
      const canonicalTarget = await canonicalizeExistingAncestor(target);
      const insideWorkspace = relativeInside(workspace, canonicalTarget) !== undefined;
      const insideTool = relativeInside(versionReal, canonicalTarget) !== undefined;
      if (!insideWorkspace && !insideTool) {
        throw pathEscape(`run argument escapes the workspace: ${arg}`);
      }
    }
  }

  private resolveRunArgv(
    manifest: Manifest,
    versionDir: string,
    args: readonly string[],
  ): string[] {
    const argv = [...manifest.runArgv];
    for (let index = 1; index < argv.length; index += 1) {
      const value = argv[index]!;
      if (
        value !== '' &&
        !value.startsWith('-') &&
        !path.isAbsolute(value) &&
        !value.includes('\0')
      ) {
        const candidate = path.resolve(versionDir, value);
        if (relativeInside(versionDir, candidate) !== undefined) {
          argv[index] = candidate;
        }
      }
    }
    return [...argv, ...args];
  }

  async runTool(
    id: string,
    version: number | string,
    args: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<WorkToolRunResult> {
    assertLive(signal);
    assertSafeSegment(id, 'work tool id');
    const normalizedVersion = normalizeVersion(version);
    return this.withLock(id, async () => {
      assertLive(signal);
      const workspace = await this.ensureWorkspace();
      const { manifest, tool, versionDir } = await this.loadVerified(
        id,
        normalizedVersion,
        workspace,
      );
      if (!Array.isArray(args)) throw invalid('run args must be an array');
      const argv = this.resolveRunArgv(manifest, versionDir, args);
      await this.validateRunArgs(
        argv.slice(manifest.runArgv.length),
        workspace.canonical,
        versionDir,
      );

      const effect = await this.makeCommandEffect({
        workspace: workspace.canonical,
        id,
        version: normalizedVersion,
        operation: 'run',
        argv,
        cwd: workspace.canonical,
      });
      const decision = await this.authorizeEffect(effect, signal);
      const step: AuthorizedStep = {
        name: 'run',
        argv,
        effect,
        decision,
        consumed: false,
      };

      const inputBackups: { path: string; target: string; content: Buffer | undefined }[] = [];
      for (const input of manifest.inputs) {
        const target = resolveWorkspaceRelative(workspace.canonical, input);
        try {
          const content = await readFile(target);
          inputBackups.push({ path: input, target, content });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            inputBackups.push({ path: input, target, content: undefined });
            continue;
          }
          throw error;
        }
      }
      const outputBackups: { path: string; target: string; content: Buffer | undefined }[] = [];
      for (const output of manifest.outputs) {
        const target = resolveWorkspaceRelative(workspace.canonical, output);
        try {
          const info = await lstat(target);
          if (info.isSymbolicLink() || !info.isFile()) {
            throw pathEscape(`work tool output is not a regular file: ${output}`);
          }
          outputBackups.push({ path: output, target, content: await readFile(target) });
        } catch (error) {
          if (error instanceof CapyAgentError) throw error;
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            outputBackups.push({ path: output, target, content: undefined });
            continue;
          }
          throw error;
        }
      }
      const restoreOutputs = async (): Promise<void> => {
        for (const backup of outputBackups) {
          if (backup.content === undefined) {
            await rm(backup.target, { force: true }).catch(() => undefined);
          } else {
            await mkdir(path.dirname(backup.target), { recursive: true });
            await writeFile(backup.target, backup.content);
          }
        }
      };

      assertLive(signal);
      this.consumeStep(step);
      const result = await this.runCommand({ argv, cwd: workspace.canonical, signal });

      if (signal?.aborted === true || result.cancelled) {
        await restoreOutputs().catch(() => undefined);
        for (const backup of inputBackups) {
          if (backup.content === undefined) {
            await rm(backup.target, { force: true }).catch(() => undefined);
          } else {
            await mkdir(path.dirname(backup.target), { recursive: true }).catch(() => undefined);
            await writeFile(backup.target, backup.content).catch(() => undefined);
          }
        }
        throw cancelled();
      }
      for (const backup of inputBackups) {
        let current: Buffer | undefined;
        try {
          current = await readFile(backup.target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (
          (backup.content?.length ?? -1) !== (current?.length ?? -1) ||
          (backup.content !== undefined && current !== undefined && !backup.content.equals(current))
        ) {
          if (backup.content === undefined) {
            await rm(backup.target, { force: true }).catch(() => undefined);
          } else {
            await mkdir(path.dirname(backup.target), { recursive: true });
            await writeFile(backup.target, backup.content);
          }
          throw new CapyAgentError(
            ERROR.STORE_CHECKSUM_MISMATCH,
            `work tool modified read-only input: ${backup.path}`,
          );
        }
      }

      const summary = workToolTail(result);
      let artifact: ToolArtifactRef | undefined;
      if (this.options.artifacts !== undefined) {
        artifact = await this.options.artifacts.put({
          runId: this.options.runId ?? 'work',
          stepId: this.options.stepId ?? `work-tool-${id}-${normalizedVersion}-run`,
          name: `work-tool-${id}-${normalizedVersion}-run.json`,
          content: JSON.stringify({
            tool,
            args,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            truncated: result.truncated,
            stdout: result.full?.stdout ?? result.stdout,
            stderr: result.full?.stderr ?? result.stderr,
            fullTruncated: result.full?.truncated ?? false,
          }),
        });
      }
      const evidenceBase = {
        entryHash: tool.entryHash,
        lockHash: tool.lockHash,
        toolVersion: CAPYAGENT_TOOL_VERSION,
      };
      return {
        tool,
        ok: !result.timedOut && result.exitCode === 0 && !result.cancelled,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        cancelled: result.cancelled,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
        summary,
        ...(artifact === undefined ? {} : { artifact }),
        evidence: {
          ...evidenceBase,
          ...(artifact === undefined ? {} : { artifact }),
        },
      };
    });
  }

  async rollbackTool(
    id: string,
    version: number | string,
    signal?: AbortSignal,
  ): Promise<WorkToolRollbackResult> {
    assertLive(signal);
    assertSafeSegment(id, 'work tool id');
    const targetVersion = normalizeVersion(version);
    return this.withLock(id, async () => {
      assertLive(signal);
      const workspace = await this.ensureWorkspace();
      const idDir = path.join(workspace.toolsRoot, id);
      const restore = await this.readRestore(idDir);
      const active = await this.readActive(idDir);
      const target = await this.loadVerified(id, targetVersion, workspace);
      const currentOutputs = await this.outputHashes(
        workspace.canonical,
        restore.outputs.map((entry) => entry.path),
      );
      for (const expected of restore.outputs) {
        const actual = currentOutputs.find((entry) => entry.path === expected.path);
        if ((actual?.sha256 ?? null) !== expected.sha256) {
          throw new CapyAgentError(
            ERROR.STORE_CHECKSUM_MISMATCH,
            `rollback refused: output ${expected.path} changed after build; resolve the conflict manually`,
          );
        }
      }
      await writeJsonAtomic(path.join(idDir, 'active.json'), {
        schemaVersion: 1,
        id,
        version: targetVersion,
        updatedAt: new Date(this.clock.now()).toISOString(),
      });
      return {
        tool: target.tool,
        fromVersion: active?.version ?? null,
        toVersion: targetVersion,
      };
    });
  }
}

/* -------------------------------------------------------------- top-level */

let defaultStore: WorkToolStore | undefined;

/** Configure the module-level store used by the two-argument convenience API. */
export function configureWorkTools(options: WorkToolStoreOptions): WorkToolStore {
  defaultStore = new WorkToolStore(options);
  return defaultStore;
}

function storeFor(options?: WorkToolStoreOptions): WorkToolStore {
  if (options !== undefined) return new WorkToolStore(options);
  if (defaultStore === undefined) {
    throw invalid('configureWorkTools(options) or pass options to the work tool function');
  }
  return defaultStore;
}

export async function buildTool(
  spec: WorkToolSpec,
  signal?: AbortSignal,
  options?: WorkToolStoreOptions,
): Promise<WorkTool> {
  return storeFor(options).buildTool(spec, signal);
}

export async function verifyTool(
  id: string,
  version: number | string,
  signal?: AbortSignal,
  options?: WorkToolStoreOptions,
): Promise<WorkToolVerifyResult> {
  return storeFor(options).verifyTool(id, version, signal);
}

export async function runTool(
  id: string,
  version: number | string,
  args: readonly string[] = [],
  signal?: AbortSignal,
  options?: WorkToolStoreOptions,
): Promise<WorkToolRunResult> {
  return storeFor(options).runTool(id, version, args, signal);
}

export async function rollbackTool(
  id: string,
  version: number | string,
  signal?: AbortSignal,
  options?: WorkToolStoreOptions,
): Promise<WorkToolRollbackResult> {
  return storeFor(options).rollbackTool(id, version, signal);
}
