import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  type SchedulesFile,
  type StoredSchedule,
  schedulesFileSchema,
  storedScheduleSchema,
} from '../../contracts/ipc.js';
import {
  isErrnoCode,
  KeyedQueue,
  withDataRootLock,
  writeFileAtomic,
} from '../../core/trace/fs-utils.js';

/**
 * 本地定时任务持久化（TRD §9.7、LY-13）。
 *
 * 文件是唯一真相：GUI 启动、服务重建后都以它为准。写入走「临时文件 + fsync +
 * rename」并持有数据根跨进程锁，崩溃只会留下旧文件或新文件。读取按记录逐条校验：
 * 单条损坏记录被隔离到 `<file>.corrupt.jsonl` 供导出修复，其余健康记录继续工作；
 * 整个文件无法解析或版本未知时进入只读，绝不覆盖原文件。
 */

export type CorruptScheduleRow = {
  readonly index: number;
  readonly raw: unknown;
  readonly issues: readonly string[];
};

export type ScheduleStoreOptions = {
  /** 测试/故障注入替换原子写；默认 `writeFileAtomic`。 */
  readonly writeFile?: (target: string, data: string) => Promise<void>;
  /** 跨进程锁等待上限。 */
  readonly lockTimeoutMs?: number;
};

type ReadResult =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'ok';
      readonly records: StoredSchedule[];
      readonly corrupt: CorruptScheduleRow[];
    };

function issueText(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string[] {
  return issues.map((issue) => `${issue.path.map(String).join('.') || '<root>'}: ${issue.message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameRecord(left: StoredSchedule | undefined, right: StoredSchedule): boolean {
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right);
}

function corruptKey(row: CorruptScheduleRow): string {
  try {
    return JSON.stringify(row.raw);
  } catch {
    return String(row.index);
  }
}

export class ScheduleStore {
  private readonly queue = new KeyedQueue();
  private readonly writeFile: (target: string, data: string) => Promise<void>;
  private readonly lockTimeoutMs: number;
  /** Last persisted snapshot observed by this instance; used for merge-on-save deltas. */
  private baseline = new Map<string, StoredSchedule>();
  private quarantine = new Map<string, CorruptScheduleRow>();
  private readOnly = false;

  constructor(
    readonly filePath: string,
    options: ScheduleStoreOptions = {},
  ) {
    this.writeFile = options.writeFile ?? ((target, data) => writeFileAtomic(target, data));
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
  }

  get quarantineFile(): string {
    return `${this.filePath}.corrupt.jsonl`;
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  /** 除主文件外隔离的损坏记录；调用方可用于诊断或导出修复。 */
  get corruptedRows(): readonly CorruptScheduleRow[] {
    return [...this.quarantine.values()].sort((left, right) => left.index - right.index);
  }

  /** 缺省文件返回空列表；单条坏记录隔离，整个文件不可解析时只读拒绝。 */
  async load(): Promise<StoredSchedule[]> {
    const result = await this.readUnlocked();
    if (result.kind === 'missing') {
      this.baseline = new Map();
      this.readOnly = false;
      return [];
    }
    this.rememberCorrupt(result.corrupt);
    this.baseline = new Map(result.records.map((record) => [record.scheduleId, record]));
    this.readOnly = false;
    if (result.corrupt.length > 0) await this.persistQuarantine().catch(() => undefined);
    return [...result.records];
  }

  /** Detailed load for callers that need to surface isolated bad rows. */
  async loadDetailed(): Promise<{ schedules: StoredSchedule[]; corrupt: CorruptScheduleRow[] }> {
    const schedules = await this.load();
    return { schedules, corrupt: [...this.corruptedRows] };
  }

  /**
   * Merge-save: valid records added/changed/removed relative to this instance's
   * last observed snapshot are applied onto the latest on-disk state under the
   * process queue and cross-process data-root lock. Concurrent store instances
   * creating/cancelling different schedules therefore never overwrite each other.
   */
  async save(schedules: readonly StoredSchedule[], updatedAt: string): Promise<void> {
    const parsed = this.validateInput(schedules);
    const run = this.queue.run(path.resolve(this.filePath), () =>
      withDataRootLock(
        path.dirname(path.resolve(this.filePath)),
        async () => {
          this.assertWritable();
          const current = await this.readUnlocked();
          const persisted = current.kind === 'missing' ? [] : current.records;
          if (current.kind === 'ok' && current.corrupt.length > 0) {
            this.rememberCorrupt(current.corrupt);
          }

          const nextMap = new Map(parsed.map((record) => [record.scheduleId, record]));
          const removed = new Set(
            [...this.baseline.keys()].filter((scheduleId) => !nextMap.has(scheduleId)),
          );
          const changed = parsed.filter(
            (record) => !sameRecord(this.baseline.get(record.scheduleId), record),
          );
          const merged: StoredSchedule[] = persisted.filter(
            (record) => !removed.has(record.scheduleId),
          );
          for (const record of changed) {
            const index = merged.findIndex((entry) => entry.scheduleId === record.scheduleId);
            if (index === -1) merged.push(record);
            else merged[index] = record;
          }

          await this.writePayload(merged, updatedAt);
          // Track the caller's view, not records discovered from other writers:
          // a later full-list save from this instance only owns the ids it knew.
          this.baseline = new Map(parsed.map((record) => [record.scheduleId, record]));
          this.readOnly = false;
          if (this.quarantine.size > 0) await this.persistQuarantine().catch(() => undefined);
          return merged;
        },
        { timeoutMs: this.lockTimeoutMs },
      ),
    );
    await run;
  }

  /**
   * Transactional read-modify-write under the queue and cross-process lock.
   * Prefer this over separate load/save for new callers that need true
   * concurrent create/cancel/tick updates.
   */
  async update(
    mutateRecords: (
      current: readonly StoredSchedule[],
    ) => readonly StoredSchedule[] | Promise<readonly StoredSchedule[]>,
    updatedAt: string,
  ): Promise<StoredSchedule[]> {
    return this.queue.run(path.resolve(this.filePath), () =>
      withDataRootLock(
        path.dirname(path.resolve(this.filePath)),
        async () => {
          this.assertWritable();
          const current = await this.readUnlocked();
          const existing = current.kind === 'missing' ? [] : current.records;
          if (current.kind === 'ok' && current.corrupt.length > 0) {
            this.rememberCorrupt(current.corrupt);
          }
          const next = this.validateInput(await mutateRecords([...existing]));
          await this.writePayload(next, updatedAt);
          this.baseline = new Map(next.map((record) => [record.scheduleId, record]));
          this.readOnly = false;
          if (this.quarantine.size > 0) await this.persistQuarantine().catch(() => undefined);
          return next;
        },
        { timeoutMs: this.lockTimeoutMs },
      ),
    );
  }

  /** Export isolated corrupt rows as JSONL for repair; never touches the main file. */
  async exportCorruption(target: string = this.quarantineFile): Promise<string> {
    const rows = this.corruptedRows;
    const lines = rows.map((row) =>
      JSON.stringify({
        schemaVersion: 1,
        index: row.index,
        issues: [...row.issues],
        raw: row.raw,
      }),
    );
    await writeFileAtomic(target, lines.length === 0 ? '' : `${lines.join('\n')}\n`);
    return target;
  }

  private validateInput(schedules: readonly StoredSchedule[]): StoredSchedule[] {
    const parsed: StoredSchedule[] = [];
    const seen = new Set<string>();
    for (const [index, record] of schedules.entries()) {
      const result = storedScheduleSchema.safeParse(record);
      if (!result.success) {
        throw new CapyAgentError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          `定时任务记录不合法（第 ${index + 1} 条）：${issueText(result.error.issues).join('; ')}`,
        );
      }
      if (seen.has(result.data.scheduleId)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `定时任务标识重复：${result.data.scheduleId}`,
        );
      }
      seen.add(result.data.scheduleId);
      parsed.push(result.data);
    }
    return parsed;
  }

  private async readUnlocked(): Promise<ReadResult> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return { kind: 'missing' };
      throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, '定时任务记录无法读取', {
        cause: error,
      });
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      this.readOnly = true;
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        '定时任务记录不是合法 JSON；为避免覆盖，已进入只读状态',
        { cause },
      );
    }

    if (!isRecord(raw) || raw.schemaVersion !== 1) {
      this.readOnly = true;
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        '定时任务记录格式或版本不受支持；为避免覆盖，已进入只读状态',
      );
    }
    const envelope = schedulesFileSchema.safeParse({
      schemaVersion: raw.schemaVersion,
      updatedAt: raw.updatedAt,
      schedules: [],
    });
    if (!envelope.success) {
      this.readOnly = true;
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `定时任务文件头不合法：${issueText(envelope.error.issues).join('; ')}`,
      );
    }
    if (!Array.isArray(raw.schedules)) {
      this.readOnly = true;
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        '定时任务文件缺少 schedules 数组；为避免覆盖，已进入只读状态',
      );
    }

    const records: StoredSchedule[] = [];
    const corrupt: CorruptScheduleRow[] = [];
    const seen = new Set<string>();
    for (const [index, item] of raw.schedules.entries()) {
      let candidate: unknown = item;
      if (isRecord(item) && 'budget' in item) {
        const { budget: _retired, ...fields } = item;
        candidate = fields;
      }
      const parsed = storedScheduleSchema.safeParse(candidate);
      if (!parsed.success) {
        corrupt.push({ index, raw: item, issues: issueText(parsed.error.issues) });
        continue;
      }
      if (seen.has(parsed.data.scheduleId)) {
        corrupt.push({
          index,
          raw: item,
          issues: [`scheduleId duplicate: ${parsed.data.scheduleId}`],
        });
        continue;
      }
      seen.add(parsed.data.scheduleId);
      records.push(parsed.data);
    }
    return { kind: 'ok', records, corrupt };
  }

  private async writePayload(
    schedules: readonly StoredSchedule[],
    updatedAt: string,
  ): Promise<void> {
    const payload: SchedulesFile = {
      schemaVersion: 1,
      updatedAt,
      schedules: [...schedules],
    };
    await this.writeFile(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  private rememberCorrupt(rows: readonly CorruptScheduleRow[]): void {
    for (const row of rows) this.quarantine.set(corruptKey(row), row);
  }

  private async persistQuarantine(): Promise<void> {
    if (this.quarantine.size === 0) return;
    const rows = this.corruptedRows;
    if (rows.length === 0) return;
    const lines = rows.map((row) =>
      JSON.stringify({
        schemaVersion: 1,
        index: row.index,
        issues: [...row.issues],
        raw: row.raw,
      }),
    );
    await writeFileAtomic(this.quarantineFile, `${lines.join('\n')}\n`);
  }

  private assertWritable(): void {
    if (this.readOnly) this.assertReadOnly();
  }

  private assertReadOnly(): never {
    throw new CapyAgentError(
      ERROR.CONTRACT_VALIDATION_FAILED,
      '定时任务文件当前为只读（原文件无法解析）；拒绝覆盖，请修复或导出后重试',
      { detail: 'schedules_read_only' },
    );
  }
}
