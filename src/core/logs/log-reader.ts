import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type {
  LogArea,
  LogFileSummary,
  LogReadRequest,
  LogReadResponse,
} from '../../contracts/ipc.js';

/**
 * 只读日志/审计读取（Issue #42、TRD §7.10A、NFR-06）。
 *
 * 围栏：只认下面登记的相对路径模式；请求里的 `fileId` 不能是绝对路径、不能含 `..`
 * 或反斜杠；`realpath` 后再校验一次仍在数据根内，符号链接不能把读取带出根。
 * 只读：本类没有写、删、清空方法；文件超过 1 MiB 直接拒绝，不假装截断成功。
 */

/** 单个日志文件上限；超过即拒绝（`LOG_FILE_TOO_LARGE`）。 */
export const MAX_LOG_FILE_BYTES = 1024 * 1024;
export const DEFAULT_LOG_LINES = 200;
export const MAX_LOG_LINES = 1000;
/** 响应字符预算，防止 1000 行 × 2048 字符撑爆 IPC。 */
export const MAX_LOG_RESPONSE_CHARS = 256 * 1024;
export const MAX_LOG_LINE_CHARS = 2000;
export const MAX_LOG_LISTED_FILES = 200;

const SEGMENT = '[A-Za-z0-9][A-Za-z0-9._+-]*';

type LogPattern = { readonly pattern: RegExp; readonly area: LogArea };

/** 固定审计文件：登记过的路径才算日志。 */
const FIXED_FILES: ReadonlyArray<{ fileId: string; area: LogArea }> = [
  { fileId: 'settings-audit.jsonl', area: 'settings' },
  { fileId: 'skill-selection.jsonl', area: 'skill' },
  { fileId: 'schedule-history.jsonl', area: 'schedule' },
];

/** 分目录日志：目录名只允许一段安全字符，文件名同理。 */
const PATTERNS: ReadonlyArray<LogPattern> = [
  { pattern: /^settings-audit\.jsonl$/, area: 'settings' },
  { pattern: /^skill-selection\.jsonl$/, area: 'skill' },
  { pattern: /^schedule-history\.jsonl$/, area: 'schedule' },
  { pattern: new RegExp(`^traces/${SEGMENT}/trace\\.jsonl$`), area: 'trace' },
  { pattern: new RegExp(`^candidates/${SEGMENT}/audit\\.jsonl$`), area: 'candidate' },
  { pattern: new RegExp(`^publish-audits/${SEGMENT}/${SEGMENT}\\.json$`), area: 'publish' },
];

const SCAN_DIRS: ReadonlyArray<{ dir: string; file: string; area: LogArea }> = [
  { dir: 'traces', file: 'trace.jsonl', area: 'trace' },
  { dir: 'candidates', file: 'audit.jsonl', area: 'candidate' },
  { dir: 'publish-audits', file: '', area: 'publish' },
];

function deny(fileId: string): never {
  throw new CapyAgentError(ERROR.LOG_PATH_DENIED, `日志路径不在只读围栏内：${fileId}`);
}

function areaOf(fileId: string): LogArea {
  for (const entry of PATTERNS) {
    if (entry.pattern.test(fileId)) return entry.area;
  }
  deny(fileId);
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function summaryOf(
  fileId: string,
  area: LogArea,
  info: {
    size: number;
    mtimeMs: number;
  },
): LogFileSummary {
  return {
    fileId,
    area,
    bytes: info.size,
    modifiedAt: new Date(info.mtimeMs).toISOString(),
  };
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

export class LocalLogReader {
  private readonly root: string;

  constructor(dataRoot: string) {
    this.root = path.resolve(dataRoot);
  }

  async list(options: { area?: LogArea } = {}): Promise<LogFileSummary[]> {
    const candidates: Array<{ relative: string; area: LogArea }> = [];
    for (const entry of FIXED_FILES) {
      if (options.area === undefined || options.area === entry.area) {
        candidates.push({ relative: entry.fileId, area: entry.area });
      }
    }

    for (const scan of SCAN_DIRS) {
      if (options.area !== undefined && options.area !== scan.area) continue;
      const dir = path.join(this.root, scan.dir);
      let names: string[];
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        names = entries
          .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
          .map((entry) => entry.name)
          .sort();
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      for (const name of names.slice(0, MAX_LOG_LISTED_FILES)) {
        if (scan.area !== 'publish') {
          candidates.push({ relative: `${scan.dir}/${name}/${scan.file}`, area: scan.area });
          continue;
        }
        try {
          const entries = await readdir(path.join(dir, name), { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) {
              continue;
            }
            candidates.push({ relative: `${scan.dir}/${name}/${entry.name}`, area: scan.area });
          }
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
    }

    const rows: LogFileSummary[] = [];
    for (const candidate of candidates) {
      try {
        const info = await lstat(path.join(this.root, candidate.relative));
        if (!info.isFile() || info.isSymbolicLink()) continue;
        rows.push(summaryOf(candidate.relative, candidate.area, info));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }

    return rows
      .sort(
        (left, right) =>
          right.modifiedAt.localeCompare(left.modifiedAt) ||
          left.fileId.localeCompare(right.fileId),
      )
      .slice(0, MAX_LOG_LISTED_FILES);
  }

  /** Runtime error log query (request/run/agent/step/phase/time/code/duration). */
  queryRuntime(filter: RuntimeLogQuery = {}): Promise<RuntimeLogRecord[]> {
    return queryRuntimeLogFiles(this.root, filter);
  }

  async read(request: LogReadRequest): Promise<LogReadResponse> {
    const fileId = request.fileId;
    if (
      fileId.includes('\\') ||
      fileId.includes('\0') ||
      fileId.includes('..') ||
      path.isAbsolute(fileId)
    ) {
      deny(fileId);
    }
    const area = areaOf(fileId);
    const root = await realpath(this.root);
    const target = path.resolve(root, ...fileId.split('/'));
    if (!inside(root, target)) deny(fileId);

    const link = await lstat(target).catch((error: unknown) => {
      if (isMissing(error)) {
        throw new CapyAgentError(ERROR.LOG_FILE_NOT_FOUND, `日志文件不存在：${fileId}`);
      }
      throw error;
    });
    if (!link.isFile() || link.isSymbolicLink()) deny(fileId);

    // realpath 后再围栏一次：目录符号链接不能把读取带出数据根。
    const actual = await realpath(target);
    if (!inside(root, actual)) deny(fileId);
    const info = await stat(actual);
    if (!info.isFile()) deny(fileId);
    if (info.size > MAX_LOG_FILE_BYTES) {
      throw new CapyAgentError(
        ERROR.LOG_FILE_TOO_LARGE,
        `日志文件超过 ${MAX_LOG_FILE_BYTES} 字节上限：${fileId}`,
      );
    }

    const raw = await readFile(actual, 'utf8');
    const all = raw.split(/\r?\n/);
    if (all.at(-1) === '') all.pop();

    const maxLines = Math.min(request.maxLines ?? DEFAULT_LOG_LINES, MAX_LOG_LINES);
    const start = Math.max(0, all.length - maxLines);
    const tail = all
      .slice(start)
      .map((line) => (line.length > MAX_LOG_LINE_CHARS ? line.slice(0, MAX_LOG_LINE_CHARS) : line));

    const kept: string[] = [];
    let chars = 0;
    for (let index = tail.length - 1; index >= 0; index -= 1) {
      const line = tail[index] ?? '';
      if (chars + line.length + 1 > MAX_LOG_RESPONSE_CHARS) break;
      kept.unshift(line);
      chars += line.length + 1;
    }

    return {
      fileId,
      area,
      lines: kept,
      truncated: start > 0 || kept.length < tail.length,
      bytes: info.size,
      modifiedAt: new Date(info.mtimeMs).toISOString(),
    };
  }
}

/* ------------------------------------------------------- runtime.jsonl query */

export const RUNTIME_LOG_DIR = 'logs';
export const RUNTIME_LOG_FILE = 'runtime.jsonl';
/** Rotated backups kept besides the active runtime.jsonl. */
export const RUNTIME_LOG_KEEP = 5;

export const RUNTIME_LOG_SOURCES = [
  'ipc',
  'model',
  'device',
  'lifecycle',
  'schedule',
  'recording',
  'app',
] as const;
export type RuntimeLogSource = (typeof RUNTIME_LOG_SOURCES)[number];
export type RuntimeLogLevel = 'error' | 'warn' | 'info' | 'debug';

export type RuntimeLogRecord = {
  readonly schemaVersion: 1;
  readonly ts: string;
  readonly level: RuntimeLogLevel;
  readonly source: RuntimeLogSource;
  readonly phase?: string;
  readonly requestId?: string;
  readonly runId?: string;
  readonly agentId?: string;
  readonly stepId?: string;
  readonly code?: string;
  readonly detail?: string;
  readonly durationMs?: number;
  readonly message?: string;
};

export type RuntimeLogQuery = {
  readonly requestId?: string;
  readonly runId?: string;
  readonly agentId?: string;
  readonly stepId?: string;
  readonly phase?: string;
  readonly code?: string;
  readonly source?: RuntimeLogSource;
  readonly level?: RuntimeLogLevel;
  readonly since?: string | number;
  readonly until?: string | number;
  readonly minDurationMs?: number;
  readonly maxDurationMs?: number;
  readonly limit?: number;
};

const RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;
const RUNTIME_PHASE = /^[a-z][a-z0-9._-]{0,60}$/;
const RUNTIME_DETAIL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;
const RUNTIME_CODE = /^[A-Z][A-Z0-9_]{0,80}$/;
const RUNTIME_MESSAGE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,80}$/;
const RUNTIME_SECRET =
  /(?:secret|token|password|passwd|apikey|api[-_ ]?key|authorization|cookie|bearer)/i;

export function runtimeLogPath(dataRoot: string): string {
  return path.join(path.resolve(dataRoot), RUNTIME_LOG_DIR, RUNTIME_LOG_FILE);
}

export function runtimeLogBackupPath(dataRoot: string, index: number): string {
  return path.join(path.resolve(dataRoot), RUNTIME_LOG_DIR, `runtime.${index}.jsonl`);
}

function runtimeId(value: unknown): string | undefined {
  return typeof value === 'string' && RUNTIME_ID.test(value) ? value : undefined;
}

function runtimePhase(value: unknown): string | undefined {
  return typeof value === 'string' && RUNTIME_PHASE.test(value) ? value : undefined;
}

function runtimeDetail(value: unknown): string | undefined {
  return typeof value === 'string' && RUNTIME_DETAIL.test(value) && !RUNTIME_SECRET.test(value)
    ? value
    : undefined;
}

function runtimeCode(value: unknown): string | undefined {
  return typeof value === 'string' && RUNTIME_CODE.test(value) ? value : undefined;
}

function runtimeMessage(value: unknown): string | undefined {
  return typeof value === 'string' && RUNTIME_MESSAGE.test(value) && !RUNTIME_SECRET.test(value)
    ? value
    : undefined;
}

/** Validate one stored line and drop every foreign/unsafe field. */
export function parseRuntimeLogRecord(raw: unknown): RuntimeLogRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  if (source.schemaVersion !== 1) return undefined;
  if (typeof source.ts !== 'string' || !Number.isFinite(Date.parse(source.ts))) return undefined;
  if (
    typeof source.level !== 'string' ||
    !['error', 'warn', 'info', 'debug'].includes(source.level)
  ) {
    return undefined;
  }
  if (
    typeof source.source !== 'string' ||
    !(RUNTIME_LOG_SOURCES as readonly string[]).includes(source.source)
  ) {
    return undefined;
  }
  const phase = runtimePhase(source.phase);
  const requestId = runtimeId(source.requestId);
  const runId = runtimeId(source.runId);
  const agentId = runtimeId(source.agentId);
  const stepId = runtimeId(source.stepId);
  const code = runtimeCode(source.code);
  const detail = runtimeDetail(source.detail);
  const message = runtimeMessage(source.message);
  const durationMs =
    typeof source.durationMs === 'number' &&
    Number.isFinite(source.durationMs) &&
    source.durationMs >= 0
      ? Math.round(source.durationMs)
      : undefined;
  return {
    schemaVersion: 1,
    ts: source.ts,
    level: source.level as RuntimeLogLevel,
    source: source.source as RuntimeLogSource,
    ...(phase === undefined ? {} : { phase }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(runId === undefined ? {} : { runId }),
    ...(agentId === undefined ? {} : { agentId }),
    ...(stepId === undefined ? {} : { stepId }),
    ...(code === undefined ? {} : { code }),
    ...(detail === undefined ? {} : { detail }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(message === undefined ? {} : { message }),
  };
}

function runtimeEpoch(value: string | number | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && !/[\\/]|\.\.|^[A-Za-z]:/.test(value)) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function matchesRuntimeQuery(record: RuntimeLogRecord, query: RuntimeLogQuery): boolean {
  if (query.requestId !== undefined && record.requestId !== query.requestId) return false;
  if (query.runId !== undefined && record.runId !== query.runId) return false;
  if (query.agentId !== undefined && record.agentId !== query.agentId) return false;
  if (query.stepId !== undefined && record.stepId !== query.stepId) return false;
  if (query.phase !== undefined && record.phase !== query.phase) return false;
  if (query.code !== undefined && record.code !== query.code) return false;
  if (query.source !== undefined && record.source !== query.source) return false;
  if (query.level !== undefined && record.level !== query.level) return false;
  const at = Date.parse(record.ts);
  const since = runtimeEpoch(query.since);
  if (since !== undefined && at < since) return false;
  const until = runtimeEpoch(query.until);
  if (until !== undefined && at > until) return false;
  if (query.minDurationMs !== undefined) {
    if (record.durationMs === undefined || record.durationMs < query.minDurationMs) return false;
  }
  if (query.maxDurationMs !== undefined) {
    if (record.durationMs === undefined || record.durationMs > query.maxDurationMs) return false;
  }
  return true;
}

/** Read active + rotated runtime logs (oldest → newest), skipping torn lines. */
export async function queryRuntimeLogFiles(
  dataRoot: string,
  filter: RuntimeLogQuery = {},
  options: { readonly keep?: number } = {},
): Promise<RuntimeLogRecord[]> {
  const keep = options.keep ?? RUNTIME_LOG_KEEP;
  const files: string[] = [];
  for (let index = keep; index >= 1; index -= 1) {
    files.push(runtimeLogBackupPath(dataRoot, index));
  }
  files.push(runtimeLogPath(dataRoot));
  const matches: RuntimeLogRecord[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        continue;
      }
      const record = parseRuntimeLogRecord(raw);
      if (record === undefined || !matchesRuntimeQuery(record, filter)) continue;
      matches.push(record);
    }
  }
  if (filter.limit !== undefined) {
    const limit = Math.max(0, Math.floor(filter.limit));
    return matches.slice(Math.max(0, matches.length - limit));
  }
  return matches;
}

/** Attach runtime query to the read-only reader without widening IPC areas. */
export class RuntimeLogReader {
  private readonly root: string;

  constructor(dataRoot: string) {
    this.root = path.resolve(dataRoot);
  }

  query(filter: RuntimeLogQuery = {}): Promise<RuntimeLogRecord[]> {
    return queryRuntimeLogFiles(this.root, filter);
  }
}
