import { rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  queryRuntimeLogFiles,
  RUNTIME_LOG_DIR,
  RUNTIME_LOG_FILE,
  RUNTIME_LOG_KEEP,
  RUNTIME_LOG_SOURCES,
  type RuntimeLogLevel,
  type RuntimeLogQuery,
  type RuntimeLogRecord,
  type RuntimeLogSource,
} from '../../core/logs/log-reader.js';
import {
  appendLineDurable,
  isErrnoCode,
  KeyedQueue,
  withDataRootLock,
} from '../../core/trace/fs-utils.js';

/**
 * 运行时错误日志（T07）。
 *
 * IPC、模型、设备与生命周期错误统一追加到 `<dataRoot>/logs/runtime.jsonl`。
 * 文件达到 10 MiB 时轮转到 `runtime.1.jsonl`…`runtime.5.jsonl`，保留 5 份历史
 * （加当前文件共 6 个）。记录按显式白名单组装，只接受安全标识符、错误码、
 * 阶段、关联 ID 与耗时；原始异常、堆栈、密钥、完整命令/路径、提示词与截图
 * 永远不会进入该文件。
 */

export type {
  RuntimeLogLevel,
  RuntimeLogQuery,
  RuntimeLogRecord,
  RuntimeLogSource,
} from '../../core/logs/log-reader.js';
export {
  RUNTIME_LOG_DIR,
  RUNTIME_LOG_FILE,
  RUNTIME_LOG_KEEP,
  RUNTIME_LOG_SOURCES,
  runtimeLogPath,
} from '../../core/logs/log-reader.js';
export const RUNTIME_LOG_MAX_BYTES = 10 * 1024 * 1024;

export type RuntimeLogInput = {
  readonly level?: RuntimeLogLevel;
  readonly source?: RuntimeLogSource | string;
  readonly phase?: string;
  readonly requestId?: string;
  readonly runId?: string;
  readonly agentId?: string;
  readonly stepId?: string;
  readonly code?: string;
  readonly detail?: string;
  readonly durationMs?: number;
  readonly at?: string | number;
  /** Only a single safe operation token is kept; free-form text is dropped. */
  readonly message?: string;
};

export type IpcLogOptions = {
  readonly dataRoot: string;
  readonly maxBytes?: number;
  readonly keep?: number;
  readonly now?: () => number;
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;
const SAFE_PHASE = /^[a-z][a-z0-9._-]{0,60}$/;
const SAFE_DETAIL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,80}$/;
const SAFE_MESSAGE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,80}$/;
const SECRET_WORDS =
  /(?:secret|token|password|passwd|apikey|api[-_ ]?key|authorization|cookie|bearer)/i;

function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ID.test(value) ? value : undefined;
}

function safePhase(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_PHASE.test(value) ? value : undefined;
}

function safeDetail(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_DETAIL.test(value) && !SECRET_WORDS.test(value)
    ? value
    : undefined;
}

function safeCode(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined;
}

function safeMessage(value: unknown): string | undefined {
  if (typeof value !== 'string' || !SAFE_MESSAGE.test(value) || SECRET_WORDS.test(value)) {
    return undefined;
  }
  return value;
}

function safeSource(value: unknown): RuntimeLogSource {
  return typeof value === 'string' && (RUNTIME_LOG_SOURCES as readonly string[]).includes(value)
    ? (value as RuntimeLogSource)
    : 'app';
}

function safeLevel(value: unknown): RuntimeLogLevel {
  return value === 'error' || value === 'warn' || value === 'info' || value === 'debug'
    ? value
    : 'info';
}

function safeDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function safeTimestamp(input: string | number | undefined, now: () => number): string {
  if (typeof input === 'number' && Number.isFinite(input)) return new Date(input).toISOString();
  if (typeof input === 'string') {
    const parsed = Date.parse(input);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(now()).toISOString();
}

function sanitizeRecord(input: RuntimeLogInput, now: () => number): RuntimeLogRecord {
  // Whitelist assembly: unknown properties (error, stack, command, args, path,
  // prompt, screenshot, apiKey, ...) are never copied, even if present at runtime.
  const source = safeSource(input.source);
  const phase = safePhase(input.phase);
  const requestId = safeId(input.requestId);
  const runId = safeId(input.runId);
  const agentId = safeId(input.agentId);
  const stepId = safeId(input.stepId);
  const code = safeCode(input.code);
  const detail = safeDetail(input.detail);
  const durationMs = safeDuration(input.durationMs);
  const message = safeMessage(input.message);
  return {
    schemaVersion: 1,
    ts: safeTimestamp(input.at, now),
    level: safeLevel(input.level),
    source,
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

export class IpcLog {
  readonly dataRoot: string;
  readonly logDir: string;
  readonly filePath: string;
  readonly maxBytes: number;
  readonly keep: number;
  private readonly now: () => number;
  private readonly queue = new KeyedQueue();

  constructor(options: IpcLogOptions | string) {
    const config: IpcLogOptions = typeof options === 'string' ? { dataRoot: options } : options;
    this.dataRoot = path.resolve(config.dataRoot);
    this.logDir = path.join(this.dataRoot, RUNTIME_LOG_DIR);
    this.filePath = path.join(this.logDir, RUNTIME_LOG_FILE);
    this.maxBytes = config.maxBytes ?? RUNTIME_LOG_MAX_BYTES;
    this.keep = config.keep ?? RUNTIME_LOG_KEEP;
    this.now = config.now ?? (() => Date.now());
  }

  backupPath(index: number): string {
    return path.join(this.logDir, `runtime.${index}.jsonl`);
  }

  async write(input: RuntimeLogInput): Promise<RuntimeLogRecord> {
    const record = sanitizeRecord(input, this.now);
    await this.appendRecord(record);
    return record;
  }

  error(input: RuntimeLogInput): Promise<RuntimeLogRecord> {
    return this.write({ ...input, level: 'error' });
  }

  warn(input: RuntimeLogInput): Promise<RuntimeLogRecord> {
    return this.write({ ...input, level: 'warn' });
  }

  info(input: RuntimeLogInput): Promise<RuntimeLogRecord> {
    return this.write({ ...input, level: 'info' });
  }

  debug(input: RuntimeLogInput): Promise<RuntimeLogRecord> {
    return this.write({ ...input, level: 'debug' });
  }

  /** Convenience wrappers for the three error sources in the brief. */
  ipcError(input: Omit<RuntimeLogInput, 'source'>): Promise<RuntimeLogRecord> {
    return this.error({ ...input, source: 'ipc' });
  }

  modelError(input: Omit<RuntimeLogInput, 'source'>): Promise<RuntimeLogRecord> {
    return this.error({ ...input, source: 'model' });
  }

  deviceError(input: Omit<RuntimeLogInput, 'source'>): Promise<RuntimeLogRecord> {
    return this.error({ ...input, source: 'device' });
  }

  query(filter: RuntimeLogQuery = {}): Promise<RuntimeLogRecord[]> {
    return queryRuntimeLogFiles(this.dataRoot, filter, { keep: this.keep });
  }

  private async appendRecord(record: RuntimeLogRecord): Promise<void> {
    const line = `${JSON.stringify(record)}\n`;
    await this.queue.run(this.filePath, () =>
      withDataRootLock(
        this.logDir,
        async () => {
          await this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
          await appendLineDurable(this.filePath, line);
        },
        { lockName: '.runtime-log.lock', timeoutMs: 10_000 },
      ),
    );
  }

  private async rotateIfNeeded(nextBytes: number): Promise<void> {
    let size = 0;
    try {
      size = (await stat(this.filePath)).size;
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return;
      throw error;
    }
    if (size === 0 || size + nextBytes <= this.maxBytes) return;
    const oldest = this.backupPath(this.keep);
    await unlink(oldest).catch((error: unknown) => {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
    });
    for (let index = this.keep - 1; index >= 1; index -= 1) {
      const source = this.backupPath(index);
      const target = this.backupPath(index + 1);
      await rename(source, target).catch((error: unknown) => {
        if (!isErrnoCode(error, 'ENOENT')) throw error;
      });
    }
    await rename(this.filePath, this.backupPath(1)).catch((error: unknown) => {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
    });
  }
}

/** Alias used by callers that prefer the domain name. */
export { IpcLog as RuntimeLog };

export function createRuntimeLog(
  dataRoot: string,
  options: Omit<IpcLogOptions, 'dataRoot'> = {},
): IpcLog {
  return new IpcLog({ dataRoot, ...options });
}

export async function queryRuntimeLog(
  dataRoot: string,
  filter: RuntimeLogQuery = {},
): Promise<RuntimeLogRecord[]> {
  return new IpcLog(dataRoot).query(filter);
}
